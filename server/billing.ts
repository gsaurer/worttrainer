import { randomUUID } from 'node:crypto'
import Stripe from 'stripe'
import { z } from 'zod'
import type { BillingTenant } from '../shared/billing.js'
import { billingAccess, type BillingState } from './billing-state.js'
import { HttpError } from './errors.js'
import type { FileStore } from './store.js'

const hour = 3_600_000
const metadataKey = 'worttrainer_account_id'
const idOf = (value: string | { id: string } | null) => typeof value === 'string' ? value : value?.id

export function billingConfiguration(env: NodeJS.ProcessEnv) {
  const config = z.object({
    BILLING_ENABLED: z.enum(['', 'true', 'false']).optional(),
    BILLING_ADMIN_ACCOUNT_IDS: z.string().optional(),
  }).parse(env)
  const adminIds = new Set((config.BILLING_ADMIN_ACCOUNT_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean).map(id => z.uuid().parse(id)))
  if (config.BILLING_ENABLED !== 'true') return { adminIds }
  const secretKey = env.WORTTRAINER_STRIPE_SECRET_KEY || env.PMS_WORKSPACE_STRIPE_SECRET_KEY
  const webhookSecret = env.WORTTRAINER_STRIPE_WEBHOOK_SECRET
  const price = env.WORTTRAINER_STRIPE_PRICE_ID
  const portal = env.WORTTRAINER_STRIPE_PORTAL_CONFIGURATION_ID
  if (!secretKey || !/^[sr]k_(?:test|live)_\w+$/.test(secretKey) || !webhookSecret || !/^whsec_\w+$/.test(webhookSecret) ||
      !price || !/^price_\w+$/.test(price) || !portal || !/^bpc_\w+$/.test(portal)) {
    throw new Error('Worttrainer billing requires a Stripe API key, its own webhook signing secret, a monthly Price ID and a Customer Portal configuration ID.')
  }
  return { adminIds, stripe: { secretKey, webhookSecret, price, portal, live: /^[sr]k_live_/.test(secretKey) } }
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

  checkout(id: string): Promise<string> {
    return this.locked(id, () => this.stripeRequest(async () => {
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
      if (state.subscription?.renewable) throw new HttpError(409, 'This account already has a subscription. Manage it in Stripe.')
      let attempt = state.checkout
      if (attempt?.sessionId) {
        const session = await this.stripe.checkout.sessions.retrieve(attempt.sessionId)
        if (idOf(session.customer) !== customer || session.livemode !== this.config.live) throw new Error('Unexpected Stripe Checkout session.')
        if (session.status === 'open' && session.url) return session.url
        if (session.status === 'complete') throw new HttpError(409, 'Stripe is still confirming your subscription. Please try again shortly.')
        if (session.status !== 'expired') throw new Error('Unexpected Stripe Checkout session status.')
        attempt = undefined
      }
      const price = await this.stripe.prices.retrieve(this.config.price)
      if (!price.active || price.livemode !== this.config.live || price.billing_scheme !== 'per_unit' ||
          price.unit_amount === null || price.unit_amount <= 0 || price.custom_unit_amount ||
          price.recurring?.interval !== 'month' || price.recurring.interval_count !== 1 || price.recurring.usage_type !== 'licensed') {
        throw new HttpError(503, 'The monthly Worttrainer subscription is not configured correctly.')
      }
      const expiresAt = Math.floor((Date.now() + 2 * hour) / 1000) * 1000
      if (attempt && !attempt.sessionId && attempt.expiresAt > Date.now() && attempt.expiresAt <= Date.now() + hour / 2) {
        // An unconfirmed request may have created an open session. Do not start a second one.
        throw new HttpError(409, 'Stripe is still confirming your Checkout session. Please try again shortly.')
      }
      if (!attempt || attempt.expiresAt <= Date.now()) {
        attempt = { key: randomUUID(), expiresAt }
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
      if (!state.customerId || !state.subscription?.renewable) throw new HttpError(409, 'This account has no subscription to manage.')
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
    let current: Stripe.Subscription | undefined
    let latest: Stripe.Subscription | undefined
    for await (const sub of this.stripe.subscriptions.list({ customer, status: 'all', expand: ['data.latest_invoice'] })) {
      if (sub.livemode !== this.config.live || idOf(sub.customer) !== customer || sub.metadata[metadataKey] !== id) {
        throw new Error('Unexpected subscription on Worttrainer Stripe customer.')
      }
      if (renewable(sub)) {
        if (current) throw new Error('Multiple active subscriptions on Worttrainer Stripe customer.')
        current = sub
      }
      if (!latest || sub.created > latest.created) latest = sub
    }
    const sub = current ?? latest
    if (!sub && state.subscription) throw new Error('Stored Worttrainer subscription was not found in Stripe.')
    let subscription = state.subscription
    if (sub) {
      const [item] = sub.items.data
      if (sub.items.has_more || sub.items.data.length !== 1 || item.price.id !== this.config.price || item.quantity !== 1) {
        throw new Error('Unexpected price on Worttrainer subscription.')
      }
      const coveredThrough = (invoice: Stripe.Invoice) => {
        if (invoice.status !== 'paid' || !['subscription_create', 'subscription_cycle'].includes(invoice.billing_reason ?? '')) return 0
        return Math.max(0, ...invoice.lines.data.filter(line => {
          const details = line.parent?.subscription_item_details
          return details?.subscription_item === item.id && !details.proration && line.period.end <= item.current_period_end
        }).map(line => line.period.end * 1000))
      }
      let paidThrough = subscription?.id === sub.id ? subscription.paidThrough ?? 0 : 0
      if (typeof sub.latest_invoice === 'object' && sub.latest_invoice) paidThrough = Math.max(paidThrough, coveredThrough(sub.latest_invoice))
      if (paidThrough < item.current_period_start * 1000 && item.current_period_start > sub.start_date) {
        for await (const invoice of this.stripe.invoices.list({ subscription: sub.id, status: 'paid' })) {
          paidThrough = Math.max(paidThrough, coveredThrough(invoice))
          if (paidThrough >= item.current_period_start * 1000 || invoice.created * 1000 < Date.now() - 34 * 24 * hour) break
        }
      }
      const endsAt = sub.ended_at ?? sub.cancel_at ?? (sub.cancel_at_period_end ? item.current_period_end : undefined)
      subscription = {
        id: sub.id, renewable: renewable(sub),
        paidThrough: paidThrough || undefined,
        endsAt: sub.pause_collection || sub.status === 'paused' ? Date.now() : endsAt ? endsAt * 1000 : undefined,
      }
    }
    const checkout = subscription && subscription.id !== state.subscription?.id ? undefined : state.checkout
    const next = { ...state, checkout, subscription, lastSyncedAt: Date.now() }
    await this.store.setBilling(id, next)
    return next
  }
}

export function billingTenants(store: FileStore, live?: boolean): BillingTenant[] {
  const dashboard = live === undefined ? undefined : `https://dashboard.stripe.com${live ? '' : '/test'}`
  return store.billingAccounts().map(({ id, email, createdAt, billing }) => ({
    id, email, createdAt, access: billingAccess(billing),
    ...(billing?.customerId && dashboard ? { stripeCustomerUrl: `${dashboard}/customers/${billing.customerId}` } : {}),
    ...(billing?.subscription && dashboard ? { stripeSubscriptionUrl: `${dashboard}/subscriptions/${billing.subscription.id}` } : {}),
    ...(billing?.lastSyncedAt ? { lastSyncedAt: new Date(billing.lastSyncedAt).toISOString() } : {}),
  }))
}
