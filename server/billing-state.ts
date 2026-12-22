import { z } from 'zod'
import type { BillingAccess } from '../shared/billing.js'
import { HttpError } from './errors.js'

const day = 86_400_000
export const gracePeriod = 2 * day
const timestamp = z.number().int().positive()
export const billingStateSchema = z.strictObject({
  trialEndsAt: timestamp,
  customerId: z.string().regex(/^cus_\w+$/).optional(),
  checkout: z.strictObject({
    key: z.uuid(),
    expiresAt: timestamp,
    sessionId: z.string().regex(/^cs_\w+$/).optional(),
  }).optional(),
  subscription: z.strictObject({
    id: z.string().regex(/^sub_\w+$/),
    renewable: z.boolean(),
    paidThrough: timestamp.optional(),
    endsAt: timestamp.optional(),
  }).optional(),
  lastSyncedAt: timestamp.optional(),
})
export type BillingState = z.infer<typeof billingStateSchema>
export const trialBilling = (now: number): BillingState => ({ trialEndsAt: now + 14 * day })
const iso = (value: number) => new Date(value).toISOString()

export function billingAccess(state?: BillingState, now = Date.now()): BillingAccess {
  if (!state) return { status: 'free', allowed: true, canManage: false }
  const sub = state.subscription
  const paidThrough = sub?.paidThrough
  const endsAt = paidThrough
    ? Math.min(sub?.endsAt ?? Infinity, paidThrough + (sub?.renewable && !sub.endsAt ? gracePeriod : 0))
    : state.trialEndsAt + gracePeriod
  const allowed = now < endsAt
  const status = !allowed ? 'restricted' : paidThrough
    ? sub?.endsAt || !sub?.renewable ? 'cancelled' : now < paidThrough ? 'paid' : 'grace'
    : now < state.trialEndsAt ? 'trial' : 'grace'
  return {
    status, allowed, canManage: sub?.renewable === true,
    trialEndsAt: iso(state.trialEndsAt), accessEndsAt: iso(endsAt),
    ...(paidThrough && sub?.renewable && !sub.endsAt ? { nextBillingAt: iso(paidThrough) } : {}),
  }
}

export function requireBillingAccess(state?: BillingState) {
  if (!billingAccess(state).allowed) throw new HttpError(402, 'A Worttrainer subscription is required to continue practicing.')
}
