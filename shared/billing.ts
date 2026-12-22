export type PaymentStatus = 'free' | 'trial' | 'grace' | 'paid' | 'cancelled' | 'restricted'

export type BillingAccess = {
  status: PaymentStatus
  allowed: boolean
  trialEndsAt?: string
  accessEndsAt?: string
  nextBillingAt?: string
  canManage: boolean
  /** Feature packs the account currently has. */
  packs: string[]
}

export type BillingTenant = {
  id: string
  email: string | null
  createdAt?: string
  access: BillingAccess
  stripeCustomerUrl?: string
  stripeSubscriptionUrls?: string[]
  lastSyncedAt?: string
}

export type AdminFeatureOverview = {
  name: string
  enabledForAll: boolean
  accountCount: number
  packs: string[]
}

export type AdminPackOverview = {
  id: string
  features: string[]
  trial: boolean
  grandfathered: boolean
  prices: string[]
}

export type AdminBillingOverview = {
  features: AdminFeatureOverview[]
  packs: AdminPackOverview[]
}
