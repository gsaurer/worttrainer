import { z } from 'zod'
import type { BillingAccess } from '../shared/billing.js'
import { HttpError } from './errors.js'

const day = 86_400_000
export const gracePeriod = 2 * day

export type FeaturePack = {
  /** Features the pack grants on the server; they add to operator feature flags. */
  features: readonly string[]
  /** Granted during the trial and its payment grace period. */
  trial?: boolean
  /** Granted to accounts that existed before billing, which never pay. */
  grandfathered?: boolean
}
export type FeaturePackCatalog = Readonly<Record<string, FeaturePack>>

/** The pack that keeps an account practicing; its state is the account's payment status. */
export const basePack = 'base'
export const practiceFeature = 'practice'
/**
 * Stripe Prices map to these IDs through configuration, never the reverse, so a pack can be
 * repriced without changing which features existing subscribers receive.
 */
export const featurePacks: FeaturePackCatalog = {
  [basePack]: { features: [practiceFeature], trial: true, grandfathered: true },
}

export const packIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/)
const timestamp = z.number().int().positive()
const subscriptionSchema = z.strictObject({
  id: z.string().regex(/^sub_\w+$/),
  packs: z.array(packIdSchema).min(1),
  renewable: z.boolean(),
  paidThrough: timestamp.optional(),
  endsAt: timestamp.optional(),
})
export const billingStateSchema = z.preprocess(value => {
  // Before feature packs, an account stored at most one subscription, which was always the base pack.
  if (!value || typeof value !== 'object' || !('subscription' in value)) return value
  const { subscription, ...rest } = value as Record<string, unknown>
  return subscription ? { ...rest, subscriptions: [{ packs: [basePack], ...subscription }] } : rest
}, z.strictObject({
  trialEndsAt: timestamp,
  customerId: z.string().regex(/^cus_\w+$/).optional(),
  checkout: z.strictObject({
    key: z.uuid(),
    expiresAt: timestamp,
    pack: packIdSchema.optional(),
    sessionId: z.string().regex(/^cs_\w+$/).optional(),
  }).optional(),
  subscriptions: z.array(subscriptionSchema).optional(),
  lastSyncedAt: timestamp.optional(),
}))
export type BillingState = z.infer<typeof billingStateSchema>
export type BillingSubscription = z.infer<typeof subscriptionSchema>
export const trialBilling = (now: number): BillingState => ({ trialEndsAt: now + 14 * day })
const iso = (value: number) => new Date(value).toISOString()

const subscriptionEnd = (sub: BillingSubscription & { paidThrough: number }) =>
  Math.min(sub.endsAt ?? Infinity, sub.paidThrough + (sub.renewable && !sub.endsAt ? gracePeriod : 0))

function packAccess(state: BillingState, pack: string, definition: FeaturePack | undefined, now: number) {
  let sub: (BillingSubscription & { paidThrough: number }) | undefined
  for (const candidate of state.subscriptions ?? []) {
    if (!candidate.packs.includes(pack) || !candidate.paidThrough) continue
    const paid = { ...candidate, paidThrough: candidate.paidThrough }
    if (!sub || subscriptionEnd(paid) > subscriptionEnd(sub)) sub = paid
  }
  const endsAt = sub ? subscriptionEnd(sub) : definition?.trial ? state.trialEndsAt + gracePeriod : 0
  return { sub, endsAt, allowed: now < endsAt }
}

/** Packs whose features an account currently has. */
export function activePacks(state?: BillingState, now = Date.now(), catalog = featurePacks): string[] {
  return Object.entries(catalog)
    .filter(([pack, definition]) => state ? packAccess(state, pack, definition, now).allowed : definition.grandfathered)
    .map(([pack]) => pack)
}

export function packFeatures(state?: BillingState, now = Date.now(), catalog = featurePacks): string[] {
  return [...new Set(activePacks(state, now, catalog).flatMap(pack => catalog[pack].features))].sort()
}

export function billingAccess(state?: BillingState, now = Date.now(), catalog = featurePacks): BillingAccess {
  const packs = activePacks(state, now, catalog)
  if (!state) return { status: 'free', allowed: true, canManage: false, packs }
  const { sub, endsAt, allowed } = packAccess(state, basePack, catalog[basePack], now)
  const paidThrough = sub?.paidThrough
  const status = !allowed ? 'restricted' : paidThrough
    ? sub?.endsAt || !sub?.renewable ? 'cancelled' : now < paidThrough ? 'paid' : 'grace'
    : now < state.trialEndsAt ? 'trial' : 'grace'
  return {
    status, allowed, packs, canManage: (state.subscriptions ?? []).some(subscription => subscription.renewable),
    trialEndsAt: iso(state.trialEndsAt), accessEndsAt: iso(endsAt),
    ...(paidThrough && sub?.renewable && !sub.endsAt ? { nextBillingAt: iso(paidThrough) } : {}),
  }
}

export function requireBillingAccess(state?: BillingState) {
  if (!packFeatures(state).includes(practiceFeature)) throw new HttpError(402, 'A Worttrainer subscription is required to continue practicing.')
}