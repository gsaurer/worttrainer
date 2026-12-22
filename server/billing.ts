import { randomUUID } from 'node:crypto'
import Stripe from 'stripe'
import { z } from 'zod'
import type { BillingTenant } from '../shared/billing.js'
import { basePack, billingAccess, featurePacks, type BillingState, type BillingSubscription, type FeaturePackCatalog } from './billing-state.js'
import { HttpError } from './errors.js'
import type { FileStore } from './store.js'

const hour = 3_600_000
const metadataKey = 'worttrainer_account_id'
const idOf = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id

/** The base pack keeps the original variable; other packs use WORTTRAINER_STRIPE_PRICE_ID_<PACK>. */
export const priceVariable = (pack: string) =>
  pack === basePack ? 'WORTTRAINER_STRIPE_PRICE_ID' : `WORTTRAINER_STRIPE_PRICE_ID_${pack.toUpperCase().replace(/-/g, '_')}`

export function billingConfiguration(env: NodeJS.ProcessEnv, catalog: FeaturePackCatalog = featurePacks) {
  const config = z.object({
    BILLING_ENABLED: z.enum(['', 'true', 'false']).optional(),
    BILLING_ADMIN_ACCOUNT_IDS: z.string().optional(),
  }).parse(env)
  const adminIds = new Set((config.BILLING_ADMIN_ACCOUNT_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean).map(id => z.uuid().parse(id)))
  if (config.BILLING_ENABLED !== 'true') return { adminIds }
  const secretKey = env.WORTTRAINER_STRIPE_SECRET_KEY || env.PMS_WORKSPACE_STRIPE_SECRET_KEY
  const webhookSecret = env.WORTTRAINER_STRIPE_WEBHOOK_SECRET
  const portal = env.WORTTRAINER_STRIPE_PORTAL_CONFIGURATION_ID
  // Each pack lists its Checkout Price first, then earlier Prices that existing subscriptions still use.
  const prices: Record<string, string[]> = {}
  const known = new Set<string>()
  for (const pack of Object.keys(catalog)) {
    const ids = (env[priceVariable(pack)] ?? '').split(',').map(id => id.trim()).filter(Boolean)
    for (const id of ids) {
      if (!/^price_\w+$/.test(id) || known.has(id)) throw new Error(`${priceVariable(pack)} must list distinct Stripe Price IDs, each used by only one feature pack.`)
      known.add(id)
    }
    if (ids.length) prices[pack] = ids
  }
  if (!secretKey || !/^[sr]k_(?:test|live)_\w+$/.test(secretKey) || !webhookSecret || !/^whsec_\w+$/.test(webhookSecret) ||
      !prices[basePack] || !portal || !/^bpc_\w+$/.test(portal)) {
    throw new Error('Worttrainer billing requires a Stripe API key, its own webhook signing secret, a monthly Price ID and a Customer Portal configuration ID.')
  }
  return { adminIds, stripe: { secretKey, webhookSecret, prices, portal, live: /^[sr]k_live_/.test(secretKey) } }
}

type StripeConfig = NonNullable<ReturnType<typeof billingConfiguration>['stripe']>
const renewable = (sub: Stripe.Subscription) => sub.status !== 'canceled' && sub.status !== 'incomplete_expired'

export class StripeBilling {
  private readonly locks = new Map<string, Promise<unknown>>()

  constructor(
    private readonly store: FileStore,
    private readonly origin: string,
    private readonly config: StripeConfig,
    private readonly stripe = new Stripe(config.secretKey, { timeout: 10_000, maxNetworkRetries: 1 }),
  ) {}

  tenants(): BillingTenant[] { return billingTenants(this.store, this.config.live) }

  private async locked<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const pending = (this.locks.get(id) ?? Promise.resolve()).then(operation, operation)
    this.locks.set(id, pending)
    try { return await pending }
    finally { if (this.locks.get(id) === pending) this.locks.delete(id) }
  }

  private async stripeRequest<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation() }
    catch (error) {
      if (!(error instanceof Stripe.errors.StripeError)) throw error
      console.error('Worttrainer Stripe request failed', { type: error.type, code: error.code, requestId: error.requestId })
      throw new HttpError(502, 'Stripe is not available right now. Please try again.')
    }
  }

  private state(id: string) {
    const state = this.store.billing(id)
    if (!state) throw new HttpError(409, 'This account does not need a subscription.')
    return state
  }

  /** Purchasable packs: those with a configured Checkout Price. */
  packs(): string[] { return Object.keys(this.config.prices) }

  configuredPrices(): Record<string, string[]> {
    return Object.fromEntries(Object.entries(this.config.prices).map(([pack, prices]) => [pack, [...prices]]))
  }

  checkout(id: string, pack: string = basePack): Promise<string> {
    return this.locked(id, () => this.stripeRequest(async () => {
      const priceId = this.config.prices[pack]?.[0]
      if (!priceId) throw new HttpError(404, 'This feature pack is not available.')
      let state = this.state(id)
      let customer = state.customerId
      if (!customer) {
        const created = await this.stripe.customers.create({ metadata: { [metadataKey]: id } }, {
          idempotencyKey: `worttrainer-customer-${id}`,
        })
        if (created.livemode !== this.config.live) throw new Error('Unexpected Stripe customer mode.')
        customer = created.id
        state = { ...state, customerId: customer }
        await this.store.setBilling(id, state)
      }

      state = await this.reconcile(id, customer, state)
      if (state.subscriptions?.some(sub => sub.renewable && sub.packs.includes(pack))) {
        throw new HttpError(409, 'This account already has a subscription. Manage it in Stripe.')
      }
      let attempt = state.checkout
      if (attempt?.sessionId) {
        const session = await this.stripe.checkout.sessions.retrieve(attempt.sessionId)
        if (idOf(session.customer) !== customer || session.livemode !== this.config.live) throw new Error('Unexpected Stripe Checkout session.')
        const samePack = (attempt.pack ?? basePack) === pack
        if (session.status === 'open' && session.url && samePack) return session.url
        if (session.status === 'complete') throw new HttpError(409, 'Stripe is still confirming your subscription. Please try again shortly.')
        if (session.status === 'open') {
          // One open Checkout per account: close the other pack's session before starting this one.
          const expired = await this.stripe.checkout.sessions.expire(session.id)
          if (expired.status !== 'expired') throw new HttpError(409, 'Stripe is still confirming your subscription. Please try again shortly.')
        } else if (session.status !== 'expired') throw new Error('Unexpected Stripe Checkout session status.')
        attempt = undefined
      }
      const price = await this.stripe.prices.retrieve(priceId)
      if (!price.active || price.livemode !== this.config.live || price.billing_scheme !== 'per_unit' ||
          price.unit_amount === null || price.unit_amount <= 0 || price.custom_unit_amount ||
          price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1 || price.recurring.usage_type !== 'licensed') {
        throw new HttpError(503, 'The monthly Worttrainer subscription is not configured correctly.')
      }
      const expiresAt = Math.floor((Date.now() + 2 * hour) / 1000) * 1000
      if (attempt && !attempt.sessionId && attempt.expiresAt > Date.now() &&
          (attempt.expiresAt <= Date.now() + hour / 2 || (attempt.pack ?? basePack) !== pack)) {
        // An unconfirmed request may have created an open session. Do not start a second one.
        throw new HttpError(409, 'Stripe is still confirming your Checkout session. Please try again shortly.')
      }
      if (!attempt || attempt.expiresAt <= Date.now()) {
        attempt = { key: randomUUID(), expiresAt, pack }
        state = { ...state, checkout: attempt }
        await this.store.setBilling(id, state)
      }
      const session = await this.stripe.checkout.sessions.create({
        mode: 'subscription', customer, payment_method_types: ['card'],
        line_items: [{ price: price.id, quantity: 1 }],
        subscription_data: { metadata: { [metadataKey]: id } },
        expires_at: attempt.expiresAt / 1000,
        success_url: `${this.origin}/billing?checkout=success`,
        cancel_url: `${this.origin}/billing`,
      }, { idempotencyKey: `worttrainer-checkout-${attempt.key}` })
      if (idOf(session.customer) !== customer || session.livemode !== this.config.live) throw new Error('Unexpected Stripe Checkout session.')
      await this.store.setBilling(id, { ...state, checkout: { ...attempt, sessionId: session.id } })
      if (session.status !== 'open' || !session.url) throw new HttpError(409, 'Stripe is still confirming your subscription. Please try again shortly.')
      return session.url
    }))
  }

  portal(id: string): Promise<string> {
    return this.locked(id, () => this.stripeRequest(async () => {
      const state = this.state(id)
      if (!state.customerId || !state.subscriptions?.some(sub => sub.renewable)) throw new HttpError(409, 'This account has no subscription to manage.')
      const session = await this.stripe.billingPortal.sessions.create({
        customer: state.customerId, configuration: this.config.portal, return_url: `${this.origin}/billing`,
      })
      return session.url
    }))
  }

  async webhook(body: Buffer, signature: string) {
    let event: Stripe.Event
    try { event = this.stripe.webhooks.constructEvent(body, signature, this.config.webhookSecret) }
    catch (error) {
      if (!(error instanceof Stripe.errors.StripeSignatureVerificationError)) throw error
      throw new HttpError(400, 'Invalid Stripe webhook signature.')
    }
    if (event.livemode !== this.config.live) throw new HttpError(400, 'Unexpected Stripe webhook mode.')
    switch (event.type) {
      case 'checkout.session.completed':
      case 'invoice.paid':
      case 'invoice.payment_failed':
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
      case 'customer.subscription.paused':
      case 'customer.subscription.resumed': {
        const customer = idOf(event.data.object.customer)
        const id = customer && this.store.billingOwner(customer)
        if (id) await this.sync(id)
      }
    }
  }

  private sync(id: string, maxAge = 0) {
    return this.locked(id, () => this.stripeRequest(async () => {
      const state = this.state(id)
      if (state.customerId && Date.now() - (state.lastSyncedAt ?? 0) >= maxAge) {
        await this.reconcile(id, state.customerId, state)
      }
    }))
  }

  start() {
    let running: Promise<void> | undefined
    let stopping = false
    const check = () => {
      if (running) return
      running = (async () => {
        for (const { id, billing } of this.store.billingAccounts()) {
          if (stopping) break
          if (!billing?.customerId) continue
          try { await this.sync(id, hour) }
          catch (error) {
            console.error('Worttrainer billing reconciliation failed for account', id, error instanceof Error ? error.message : 'Unknown error')
          }
        }
      })().finally(() => { running = undefined })
    }
    check()
    const timer = setInterval(check, 15 * 60_000)
    return async () => { stopping = true; clearInterval(timer); await running }
  }

  private async reconcile(id: string, customer: string, state: BillingState): Promise<BillingState> {
    // Read current Stripe state, not the webhook payload: events may arrive out of order.
    const packOf = new Map(Object.entries(this.config.prices).flatMap(([pack, ids]) => ids.map(price => [price, pack] as const)))
    const packsOf = (sub: Stripe.Subscription) => {
      if (sub.items.has_more || !sub.items.data.length) throw new Error('Unexpected items on Worttrainer subscription.')
      return [...new Set(sub.items.data.map(item => {
        const pack = packOf.get(item.price.id)
        if (!pack || item.quantity !== 1) throw new Error('Unexpected price on Worttrainer subscription.')
        return pack
      }))].sort()
    }
    const found: Stripe.Subscription[] = []
    for await (const sub of this.stripe.subscriptions.list({ customer, status: 'all', expand: ['data.latest_invoice'] })) {
      if (sub.livemode !== this.config.live || idOf(sub.customer) !== customer || sub.metadata[metadataKey] !== id) {
        throw new Error('Unexpected subscription on Worttrainer Stripe customer.')
      }
      found.push(sub)
    }
    const stored = state.subscriptions ?? []
    if (stored.some(sub => !found.some(candidate => candidate.id === sub.id))) throw new Error('Stored Worttrainer subscription was not found in Stripe.')
    // Keep every renewable subscription, and the latest ended one for each pack no renewable subscription covers.
    const kept = found.filter(renewable).map(sub => ({ sub, packs: packsOf(sub) }))
    const covered = new Set(kept.flatMap(({ packs }) => packs))
    for (const sub of found.filter(sub => !renewable(sub)).sort((a, b) => b.created - a.created)) {
      const packs = packsOf(sub)
      if (packs.some(pack => !covered.has(pack))) {
        kept.push({ sub, packs })
        for (const pack of packs) covered.add(pack)
      }
    }
    const subscriptions: BillingSubscription[] = []
    for (const { sub, packs } of kept.sort((a, b) => a.sub.created - b.sub.created)) {
      const items = sub.items.data
      const itemIds = new Set(items.map(item => item.id))
      const periodStart = Math.min(...items.map(item => item.current_period_start))
      const periodEnd = Math.max(...items.map(item => item.current_period_end))
      const coveredThrough = (invoice: Stripe.Invoice) => {
        if (invoice.status !== 'paid' || !['subscription_create', 'subscription_cycle'].includes(invoice.billing_reason ?? '')) return 0
        return Math.max(0, ...invoice.lines.data.filter(line => {
          const details = line.parent?.subscription_item_details
          return !!details && itemIds.has(details.subscription_item ?? '') && !details.proration && line.period.end <= periodEnd
        }).map(line => line.period.end * 1000))
      }
      let paidThrough = stored.find(previous => previous.id === sub.id)?.paidThrough ?? 0
      if (typeof sub.latest_invoice === 'object' && sub.latest_invoice) paidThrough = Math.max(paidThrough, coveredThrough(sub.latest_invoice))
      if (paidThrough < periodStart * 1000 && periodStart > sub.start_date) {
        for await (const invoice of this.stripe.invoices.list({ subscription: sub.id, status: 'paid' })) {
          paidThrough = Math.max(paidThrough, coveredThrough(invoice))
          if (paidThrough >= periodStart * 1000 || invoice.created * 1000 < Date.now() - 34 * 24 * hour) break
        }
      }
      const endsAt = sub.ended_at ?? sub.cancel_at ?? (sub.cancel_at_period_end ? periodEnd : undefined)
      subscriptions.push({
        id: sub.id, packs, renewable: renewable(sub),
        paidThrough: paidThrough || undefined,
        endsAt: sub.pause_collection || sub.status === 'paused' ? Date.now() : endsAt ? endsAt * 1000 : undefined,
      })
    }
    const pending = state.checkout?.pack ?? basePack
    const started = subscriptions.some(sub => sub.packs.includes(pending) && !stored.some(previous => previous.id === sub.id))
    const next: BillingState = { ...state, checkout: started ? undefined : state.checkout, lastSyncedAt: Date.now() }
    if (subscriptions.length) next.subscriptions = subscriptions
    else delete next.subscriptions
    await this.store.setBilling(id, next)
    return next
  }
}
export function billingTenants(store: FileStore, live?: boolean): BillingTenant[] {
  const dashboard = live === undefined ? undefined : `https://dashboard.stripe.com${live ? '' : '/test'}`
  return store.billingAccounts().map(({ id, email, createdAt, billing }) => ({
    id, email, createdAt, access: billingAccess(billing),
    ...(billing?.customerId && dashboard ? { stripeCustomerUrl: `${dashboard}/customers/${billing.customerId}` } : {}),
    ...(billing?.subscriptions?.length && dashboard ? { stripeSubscriptionUrls: billing.subscriptions.map(sub => `${dashboard}/subscriptions/${sub.id}`) } : {}),
    ...(billing?.lastSyncedAt ? { lastSyncedAt: new Date(billing.lastSyncedAt).toISOString() } : {}),
  }))
}
