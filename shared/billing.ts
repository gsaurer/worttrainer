export type PaymentStatus = 'free' | 'trial' | 'grace' | 'paid' | 'cancelled' | 'restricted'

export type BillingAccess = {
  status: PaymentStatus
  allowed: boolean
  trialEndsAt?: string
  accessEndsAt?: string
  nextBillingAt?: string
  canManage: boolean
}

export type BillingTenant = {
  id: string
  email: string | null
  createdAt?: string
  access: BillingAccess
  stripeCustomerUrl?: string
  stripeSubscriptionUrl?: string
  lastSyncedAt?: string
}
