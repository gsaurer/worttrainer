// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import express from 'express'
import Stripe from 'stripe'
import request from 'supertest'
import { expect, it, vi } from 'vitest'
import { createApp } from './app.js'
import { billingConfiguration, StripeBilling } from './billing.js'
import { activePacks, billingAccess, billingStateSchema, gracePeriod, packFeatures, trialBilling } from './billing-state.js'
import { FileStore } from './store.js'

const origin = 'http://localhost:5182'
const day = 86_400_000
const hourMs = 3_600_000
const config = {
  secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake',
  prices: { base: ['price_words'] }, portal: 'bpc_words', live: false,
}

it('ends trial and renewal access at the exact deadlines without extending a cancelled subscription', () => {
  const start = Date.UTC(2026, 11, 1)
  const trial = trialBilling(start)
  expect(billingAccess(undefined, start + 365 * day)).toMatchObject({ status: 'free', allowed: true })
  expect(billingAccess(trial, start + 14 * day - 1)).toMatchObject({ status: 'trial', allowed: true })
  expect(billingAccess(trial, start + 14 * day)).toMatchObject({ status: 'grace', allowed: true })
  expect(billingAccess(trial, start + 16 * day - 1)).toMatchObject({ status: 'grace', allowed: true })
  expect(billingAccess(trial, start + 16 * day)).toMatchObject({ status: 'restricted', allowed: false })
  const paidThrough = start + 40 * day
  const subscription = { id: 'sub_words', packs: ['base'], renewable: true, paidThrough }
  const paid = { ...trial, subscriptions: [subscription] }
  expect(billingAccess(paid, paidThrough - 1)).toMatchObject({ status: 'paid', allowed: true })
  expect(billingAccess(paid, paidThrough)).toMatchObject({ status: 'grace', allowed: true })
  expect(billingAccess(paid, paidThrough + gracePeriod)).toMatchObject({ status: 'restricted', allowed: false, canManage: true })
  const cancelled = { ...paid, subscriptions: [{ ...subscription, endsAt: paidThrough - day }] }
  expect(billingAccess(cancelled, paidThrough - day - 1)).toMatchObject({ status: 'cancelled', allowed: true })
  expect(billingAccess(cancelled, paidThrough - day)).toMatchObject({ status: 'restricted', allowed: false })
})

it('reuses the Property Management key only with dedicated Worttrainer configuration', () => {
  const env = {
    BILLING_ENABLED: 'true', PMS_WORKSPACE_STRIPE_SECRET_KEY: config.secretKey,
    WORTTRAINER_STRIPE_PRICE_ID: 'price_words', WORTTRAINER_STRIPE_PORTAL_CONFIGURATION_ID: config.portal,
  }
  expect(() => billingConfiguration(env)).toThrow('its own webhook signing secret')
  expect(billingConfiguration({ ...env, WORTTRAINER_STRIPE_WEBHOOK_SECRET: config.webhookSecret }).stripe).toEqual(config)
})

it('persists new trials, protects practice and admin, and only restores access after a verified paid invoice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worttrainer-billing-'))
  const file = join(dir, 'store.json')
  const stripeApi = express()
  stripeApi.use(express.urlencoded({ extended: true }))
  const id = randomUUID()
  const credentials = { salt: '44'.repeat(16), passwordHash: '44'.repeat(64) }
  const adminToken = 'a'.repeat(43)
  let subscription: object | undefined
  const listSubscriptions = vi.fn()
  const createCheckout = vi.fn()
  const checkout = { id: 'cs_example', customer: 'cus_words', livemode: false, status: 'open', url: 'https://checkout.stripe.com/c/pay/cs_example' }
  stripeApi.post('/v1/customers', (req, res) => {
    expect(req.body.email).toBeUndefined()
    res.json({ id: 'cus_words', livemode: false })
  })
  stripeApi.get('/v1/subscriptions', (req, res) => {
    listSubscriptions(req.query.customer)
    res.json({ object: 'list', has_more: false, data: subscription ? [subscription] : [] })
  })
  stripeApi.get('/v1/prices/price_words', (_req, res) => {
    res.json({ id: 'price_words', active: true, livemode: false, billing_scheme: 'per_unit', unit_amount: 500, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } })
  })
  stripeApi.post('/v1/checkout/sessions', (req, res) => {
    createCheckout(req.body, req.get('idempotency-key'))
    res.json(checkout)
  })
  stripeApi.get('/v1/checkout/sessions/cs_example', (_req, res) => { res.json(checkout) })
  const server = stripeApi.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Stripe mock did not open a TCP port.')
    const stripe = new Stripe(config.secretKey, { host: '127.0.0.1', port: address.port, protocol: 'http', maxNetworkRetries: 0 })
    let store = await FileStore.open(file)
    await store.register({ email: 'admin@example.test', ...credentials }, {
      accountId: id, tokenHash: createHash('sha256').update(adminToken).digest('hex'), expiresAt: Date.now() + day,
    })
    const adminCookie = `worttrainer_session=${adminToken}`
    const makeApp = () => createApp({ store, origin, secureCookie: false, billing: new StripeBilling(store, origin, config, stripe), billingAdminIds: new Set([id]) })
    let app = makeApp()
    const signup = await request(app).post('/api/signup').set('Origin', origin).send({ email: 'new@example.test', password: 'a sample long passphrase' }).expect(201)
    const cookies: unknown = signup.headers['set-cookie']
    if (!Array.isArray(cookies) || typeof cookies[0] !== 'string') throw new Error('Expected a session cookie.')
    const cookie = cookies[0].split(';')[0]
    const account = store.billingAccounts().find(account => account.email === 'new@example.test')!
    const trialEndsAt = Date.parse(account.createdAt!) + 14 * day
    expect(signup.body.billing).toMatchObject({ status: 'trial', trialEndsAt: new Date(trialEndsAt).toISOString() })
    expect(signup.body.billingAdmin).toBeUndefined()
    await request(app).get('/api/admin/tenants').expect(401)
    await request(app).get('/api/admin/tenants').set('Cookie', cookie).expect(403)
    const admin = await request(app).get('/api/admin/tenants').set('Cookie', adminCookie).expect(200)
    expect(admin.body).toEqual([
      { id, email: 'admin@example.test', createdAt: expect.any(String), access: { status: 'free', allowed: true, canManage: false, packs: ['base'] } },
      { id: account.id, email: account.email, createdAt: account.createdAt, access: signup.body.billing },
    ])
    const mcp = await request(app).post('/api/mcp/token').set('Origin', origin).set('Cookie', cookie).send({}).expect(201)
    store = await FileStore.open(file)
    expect(store.billing(account.id)).toEqual({ trialEndsAt })
    await store.setBilling(account.id, { trialEndsAt: Date.now() - gracePeriod - 1 })
    app = makeApp()
    await request(app).get('/api/words').set('Cookie', adminCookie).expect(200)
    await request(app).get('/api/words').set('Cookie', cookie).expect(402)
    await request(app).get('/api/export').set('Cookie', cookie).expect(200)
    await request(app).post('/api/mcp').set('Host', 'localhost:5182').set('Authorization', `Bearer ${mcp.body.token}`).send({}).expect(402)
    const post = (path: string, session: string) => request(app).post(path).set('Origin', origin).set('Cookie', session).send({})
    await post('/api/billing/checkout', adminCookie).expect(409)
    await post('/api/billing/checkout', cookie).expect(200, { url: checkout.url })
    await post('/api/billing/checkout', cookie).expect(200, { url: checkout.url })
    expect(createCheckout).toHaveBeenCalledTimes(1)
    expect(createCheckout).toHaveBeenCalledWith(expect.objectContaining({
      customer: 'cus_words', mode: 'subscription',
      line_items: [{ price: 'price_words', quantity: '1' }],
    }), expect.stringMatching(/^worttrainer-checkout-/))

    const sendWebhook = (customer: string, valid: boolean) => {
      const payload = JSON.stringify({ livemode: false, type: 'invoice.paid', data: { object: { customer } } })
      const signature = valid ? stripe.webhooks.generateTestHeaderString({ payload, secret: config.webhookSecret }) : 'forged'
      return request(app).post('/api/billing/stripe/webhook').set('Stripe-Signature', signature).type('json').send(payload)
    }
    listSubscriptions.mockClear()
    await sendWebhook('cus_words', false).expect(400)
    await sendWebhook('cus_other_app', true).expect(204)
    expect(listSubscriptions).not.toHaveBeenCalled()
    const start = Math.floor(Date.now() / 1000)
    const end = start + 30 * day / 1000
    const invoice = { status: 'open', billing_reason: 'subscription_create', lines: { data: [{
      period: { end }, parent: { subscription_item_details: { subscription_item: 'si_words', proration: false } },
    }] } }
    subscription = {
      id: 'sub_words', customer: 'cus_words', metadata: { worttrainer_account_id: account.id }, livemode: false,
      created: start, start_date: start, status: 'active', latest_invoice: invoice,
      items: { has_more: false, data: [{ id: 'si_words', price: { id: 'price_words' }, quantity: 1, current_period_start: start, current_period_end: end }] },
    }
    await sendWebhook('cus_words', true).expect(204)
    await request(app).get('/api/words').set('Cookie', cookie).expect(402)
    invoice.status = 'paid'
    await sendWebhook('cus_words', true).expect(204)
    await request(app).get('/api/words').set('Cookie', cookie).expect(200)
    expect(billingAccess((await FileStore.open(file)).billing(account.id))).toMatchObject({ status: 'paid', nextBillingAt: new Date(end * 1000).toISOString() })
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)

const catalog = {
  base: { features: ['practice'], trial: true, grandfathered: true },
  'photo-check': { features: ['challenge-auto-check'] },
}

it('grants each feature pack from its own paid subscription and moves legacy subscriptions to the base pack', () => {
  const start = Date.UTC(2026, 11, 1)
  const trial = trialBilling(start)
  expect(packFeatures(undefined, start, catalog)).toEqual(['practice'])
  expect(activePacks(trial, start, catalog)).toEqual(['base'])
  const addOnEnds = start + 30 * day
  const state = { ...trial, subscriptions: [
    { id: 'sub_base', packs: ['base'], renewable: true, paidThrough: start + 60 * day },
    { id: 'sub_photo', packs: ['photo-check'], renewable: false, paidThrough: addOnEnds, endsAt: addOnEnds },
  ] }
  expect(packFeatures(state, addOnEnds - 1, catalog)).toEqual(['challenge-auto-check', 'practice'])
  expect(billingAccess(state, addOnEnds, catalog)).toMatchObject({ status: 'paid', allowed: true, packs: ['base'] })
  const unpaidAddOn = { ...trial, subscriptions: [{ id: 'sub_photo', packs: ['photo-check'], renewable: true }] }
  expect(activePacks(unpaidAddOn, start, catalog)).toEqual(['base'])
  expect(billingAccess({ ...unpaidAddOn, subscriptions: [{ ...unpaidAddOn.subscriptions[0], paidThrough: addOnEnds }] }, start + 16 * day, catalog))
    .toMatchObject({ status: 'restricted', allowed: false, packs: ['photo-check'] })

  const legacy = billingStateSchema.parse({ trialEndsAt: start, subscription: { id: 'sub_old', renewable: true, paidThrough: addOnEnds } })
  expect(legacy).toEqual({ trialEndsAt: start, subscriptions: [{ id: 'sub_old', packs: ['base'], renewable: true, paidThrough: addOnEnds }] })
  expect(billingAccess(legacy, addOnEnds - 1)).toMatchObject({ status: 'paid', packs: ['base'] })
})

it('maps Stripe Prices to feature packs and keeps earlier prices recognized', () => {
  const env = {
    BILLING_ENABLED: 'true', WORTTRAINER_STRIPE_SECRET_KEY: config.secretKey, WORTTRAINER_STRIPE_WEBHOOK_SECRET: config.webhookSecret,
    WORTTRAINER_STRIPE_PORTAL_CONFIGURATION_ID: config.portal,
    WORTTRAINER_STRIPE_PRICE_ID: 'price_new, price_old', WORTTRAINER_STRIPE_PRICE_ID_PHOTO_CHECK: 'price_photo',
  }
  expect(billingConfiguration(env, catalog).stripe?.prices).toEqual({ base: ['price_new', 'price_old'], 'photo-check': ['price_photo'] })
  expect(() => billingConfiguration({ ...env, WORTTRAINER_STRIPE_PRICE_ID_PHOTO_CHECK: 'price_old' }, catalog)).toThrow('only one feature pack')
  expect(() => billingConfiguration({ ...env, WORTTRAINER_STRIPE_PRICE_ID: '' }, catalog)).toThrow('monthly Price ID')
})

it('buys an add-on pack beside the base subscription, replacing an open Checkout for another pack', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'worttrainer-packs-'))
  const stripeApi = express()
  stripeApi.use(express.urlencoded({ extended: true }))
  const id = randomUUID()
  const start = Math.floor(Date.now() / 1000) - 3600
  const end = start + 30 * day / 1000
  const expire = vi.fn()
  const createCheckout = vi.fn()
  stripeApi.get('/v1/subscriptions', (_req, res) => {
    res.json({ object: 'list', has_more: false, data: [{
      id: 'sub_base', customer: 'cus_words', metadata: { worttrainer_account_id: id }, livemode: false,
      created: start, start_date: start, status: 'active',
      latest_invoice: { status: 'paid', billing_reason: 'subscription_create', lines: { data: [{
        period: { end }, parent: { subscription_item_details: { subscription_item: 'si_base', proration: false } },
      }] } },
      items: { has_more: false, data: [{ id: 'si_base', price: { id: 'price_old' }, quantity: 1, current_period_start: start, current_period_end: end }] },
    }] })
  })
  stripeApi.get('/v1/checkout/sessions/cs_lists', (_req, res) => {
    res.json({ id: 'cs_lists', customer: 'cus_words', livemode: false, status: 'open', url: 'https://checkout.stripe.com/c/pay/cs_lists' })
  })
  stripeApi.post('/v1/checkout/sessions/cs_lists/expire', (_req, res) => {
    expire()
    res.json({ id: 'cs_lists', customer: 'cus_words', livemode: false, status: 'expired' })
  })
  stripeApi.get('/v1/prices/price_photo', (_req, res) => {
    res.json({ id: 'price_photo', active: true, livemode: false, billing_scheme: 'per_unit', unit_amount: 300, recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } })
  })
  stripeApi.post('/v1/checkout/sessions', (req, res) => {
    createCheckout(req.body)
    res.json({ id: 'cs_photo', customer: 'cus_words', livemode: false, status: 'open', url: 'https://checkout.stripe.com/c/pay/cs_photo' })
  })
  const server = stripeApi.listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Stripe mock did not open a TCP port.')
    const stripe = new Stripe(config.secretKey, { host: '127.0.0.1', port: address.port, protocol: 'http', maxNetworkRetries: 0 })
    const store = await FileStore.open(join(dir, 'store.json'))
    await store.register({ email: 'packs@example.test', salt: '55'.repeat(16), passwordHash: '55'.repeat(64) }, {
      accountId: id, tokenHash: '5'.repeat(64), expiresAt: Date.now() + day,
    })
    await store.setBilling(id, {
      trialEndsAt: Date.now() - 30 * day, customerId: 'cus_words',
      subscriptions: [{ id: 'sub_base', packs: ['base'], renewable: true }],
      checkout: { key: randomUUID(), expiresAt: Date.now() + hourMs, pack: 'word-lists', sessionId: 'cs_lists' },
    })
    const billing = new StripeBilling(store, origin, { ...config, prices: { base: ['price_new', 'price_old'], 'photo-check': ['price_photo'], 'word-lists': ['price_lists'] } }, stripe)
    expect(billing.packs()).toEqual(['base', 'photo-check', 'word-lists'])

    await expect(billing.checkout(id, 'photo-check')).resolves.toBe('https://checkout.stripe.com/c/pay/cs_photo')
    expect(expire).toHaveBeenCalledTimes(1)
    expect(createCheckout).toHaveBeenCalledWith(expect.objectContaining({ line_items: [{ price: 'price_photo', quantity: '1' }] }))
    expect(store.billing(id)).toMatchObject({
      subscriptions: [{ id: 'sub_base', packs: ['base'], renewable: true, paidThrough: end * 1000 }],
      checkout: { pack: 'photo-check', sessionId: 'cs_photo' },
    })
    await expect(billing.checkout(id, 'base')).rejects.toMatchObject({ status: 409 })
    await expect(billing.checkout(id, 'unknown')).rejects.toMatchObject({ status: 404 })
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}, 15_000)