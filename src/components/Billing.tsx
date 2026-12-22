import { useEffect, useState } from 'react'
import type { AdminBillingOverview, BillingAccess, BillingTenant, PaymentStatus } from '../../shared/billing'
import { useI18n } from '../i18n/context'
import type { Message } from '../i18n/messages'
import { api } from '../lib/api'
import { errorMessage } from '../lib/words'
import { Brand } from './Icons'
import { DataExport } from './DataExport'

const statuses = {
  free: 'Free', trial: 'Trial', grace: 'Payment grace period',
  paid: 'Paid', cancelled: 'Not renewing', restricted: 'Access restricted',
} satisfies Record<PaymentStatus, Message>

export function BillingNotice({ access }: { access: BillingAccess }) {
  const { t, date } = useI18n()
  if (access.status !== 'trial' && access.status !== 'grace') return null
  const deadline = access.status === 'trial' ? access.trialEndsAt : access.accessEndsAt
  if (!deadline) return null
  return <p className="notice">{t(access.status === 'trial' ? 'Your free trial ends on {date}.' : 'To keep practicing, pay by {date}.', { date: date(deadline) })}{' '}<a href="/billing">{t('Billing')}</a></p>
}

export function BillingPage({ access, admin, signOut }: { access?: BillingAccess; admin?: boolean; signOut: () => Promise<void> }) {
  const { t, date, message } = useI18n()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const returnedFromCheckout = new URLSearchParams(window.location.search).get('checkout') === 'success'

  async function act(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() }
    catch (error) { setError(errorMessage(error)) }
    finally { setBusy(false) }
  }

  return <div className="app-shell billing-shell"><header className="site-header"><Brand /></header>
    <main className="workspace-content">
      <h1>{t('Billing')}</h1>
      {error && <p className="error" role="alert">{message(error)}</p>}
      <section aria-label={t('Subscription')} className="word-panel billing-panel">
        <h2>{t(statuses[access?.status ?? 'free'])}</h2>
        {!access || access.status === 'free' ? <p>{t('Your account stays free. No subscription is needed.')}</p> : <>
          {returnedFromCheckout && access.status !== 'paid' && <p role="status" className="notice">{t('Waiting for Stripe to confirm payment. This page updates automatically.')}</p>}
          {access.status === 'trial' && access.trialEndsAt && <p>{t('Your free trial ends on {date}.', { date: date(access.trialEndsAt) })}</p>}
          {access.allowed && access.accessEndsAt && <p>{t('Your current access ends on {date}.', { date: date(access.accessEndsAt) })}</p>}
          {!access.allowed && <p>{t('A Worttrainer subscription is required to continue practicing.')}</p>}
          {access.nextBillingAt && access.status === 'paid' && <p>{t('Next billing: {date}', { date: date(access.nextBillingAt) })}</p>}
          <button type="button" className="button primary" disabled={busy} onClick={() => void act(async () => {
            const { url } = await (access.canManage ? api.billingPortal() : api.billingCheckout())
            window.location.assign(url)
          })}>{t(access.canManage ? 'Manage subscription in Stripe' : 'Subscribe monthly in Stripe')}</button>
        </>}
      </section>
      {access && !access.allowed && <section className="word-panel billing-panel"><h2>{t('Your data')}</h2><DataExport /></section>}
      <div className="billing-actions">
        {access?.allowed !== false && <a href="/">{t('Home')}</a>}
        {admin && <a href="/admin">{t('Admin portal')}</a>}
        <button type="button" className="text-button" disabled={busy} onClick={() => void act(signOut)}>{t('Sign out')}</button>
      </div>
    </main>
  </div>
}

export function AdminBillingPage({ admin }: { admin: boolean }) {
  const { t, date, message } = useI18n()
  const [tenants, setTenants] = useState<BillingTenant[] | null>(null)
  const [configuration, setConfiguration] = useState<AdminBillingOverview | null>(null)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState('all')

  useEffect(() => {
    if (!admin) return
    let active = true
    void Promise.all([api.billingTenants(), api.billingConfiguration()]).then(([rows, config]) => {
      if (active) { setTenants(rows); setConfiguration(config) }
    })
      .catch(error => { if (active) setError(errorMessage(error)) })
    return () => { active = false }
  }, [admin])

  const rows = tenants?.filter(({ access }) => filter === 'all' || access.status === filter)
  const displayDate = (value?: string) => value ? date(value) : '—'
  return <div className="app-shell billing-shell"><header className="site-header"><Brand /><a href="/">{t('Home')}</a></header>
    <main className="workspace-content">
      <h1>{t('Admin portal')}</h1>
      {!admin ? <p className="error" role="alert">{t('Administrator access is required.')}</p>
        : error ? <p className="error" role="alert">{message(error)}</p>
          : !rows || !configuration ? <p role="status">{t('Loading tenants…')}</p> : <>
            <section className="word-panel billing-panel">
              <h2>{t('Feature configuration')}</h2>
              <h3>{t('Feature switches')}</h3>
              <div className="overview-table billing-table" tabIndex={0} role="region" aria-label={t('Feature switches')}>
                <table>
                  <thead><tr>{(['Feature', 'Enabled for all', 'Account overrides', 'Included in packs'] as const).map(title => <th key={title} scope="col">{t(title)}</th>)}</tr></thead>
                  <tbody>{configuration.features.map(feature => <tr key={feature.name}>
                    <th scope="row">{feature.name}</th>
                    <td>{t(feature.enabledForAll ? 'Yes' : 'No')}</td>
                    <td>{feature.accountCount}</td>
                    <td>{feature.packs.join(', ') || '—'}</td>
                  </tr>)}</tbody>
                </table>
              </div>
              <h3>{t('Pack definitions and Stripe Prices')}</h3>
              <div className="overview-table billing-table" tabIndex={0} role="region" aria-label={t('Pack definitions and Stripe Prices')}>
                <table>
                  <thead><tr>{(['Pack', 'Features', 'Trial', 'Free for existing accounts', 'Stripe Prices'] as const).map(title => <th key={title} scope="col">{t(title)}</th>)}</tr></thead>
                  <tbody>{configuration.packs.map(pack => <tr key={pack.id}>
                    <th scope="row">{pack.id}</th>
                    <td>{pack.features.join(', ')}</td>
                    <td>{t(pack.trial ? 'Yes' : 'No')}</td>
                    <td>{t(pack.grandfathered ? 'Yes' : 'No')}</td>
                    <td>{pack.prices.join(', ') || '—'}</td>
                  </tr>)}</tbody>
                </table>
              </div>
            </section>
            <label>{t('Payment status')}{' '}<select value={filter} onChange={event => setFilter(event.target.value)}>
              <option value="all">{t('All payment statuses')}</option>
              {Object.entries(statuses).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
            </select></label>
            <div className="overview-table billing-table" tabIndex={0} role="region" aria-label={t('Tenant billing overview')}>
              <table>
                <caption>{t('Tenant billing overview')}</caption>
                <thead><tr>{(['Tenant', 'Created', 'Payment status', 'Feature packs', 'Trial ends', 'Access ends', 'Next billing', 'Last Stripe sync', 'Stripe'] as const).map(title => <th key={title} scope="col">{t(title)}</th>)}</tr></thead>
                <tbody>{rows.length ? rows.map(tenant => <tr key={tenant.id}>
                  <th scope="row">{tenant.email ?? t('Legacy account')}<small>{tenant.id}</small></th>
                  <td>{displayDate(tenant.createdAt)}</td>
                  <td>{t(statuses[tenant.access.status])}</td>
                  <td>{tenant.access.packs.join(', ') || '—'}</td>
                  <td>{displayDate(tenant.access.trialEndsAt)}</td>
                  <td>{displayDate(tenant.access.accessEndsAt)}</td>
                  <td>{displayDate(tenant.access.status === 'paid' ? tenant.access.nextBillingAt : undefined)}</td>
                  <td>{displayDate(tenant.lastSyncedAt)}</td>
                  <td>{tenant.stripeCustomerUrl && <a href={tenant.stripeCustomerUrl} target="_blank" rel="noreferrer">{t('Customer')}</a>}
                    {tenant.stripeSubscriptionUrls?.map(url => <a key={url} href={url} target="_blank" rel="noreferrer">{t('Subscription')}</a>)}
                    {!tenant.stripeCustomerUrl && '—'}</td>
                </tr>) : <tr><td colSpan={9}>{t('No matching tenants.')}</td></tr>}</tbody>
              </table>
            </div>
          </>}
    </main>
  </div>
}
