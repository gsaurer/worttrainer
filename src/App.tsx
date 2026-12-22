import { useEffect, useRef, useState } from 'react'
import { ChevronDown, CircleUserRound, Download, List, LogOut, Plus, Settings } from 'lucide-react'
import type { AuthState, WebsiteLanguage } from '../shared/model'
import { api } from './lib/api'
import { FeaturesProvider, noFeatures, useFeature } from './lib/features'
import { errorMessage } from './lib/words'
import { useWords } from './hooks/useWords'
import { Auth } from './components/Auth'
import { FirstRun } from './components/FirstRun'
import { Brand } from './components/Icons'
import { Collection } from './components/Collection'
import { AddWord } from './components/AddWord'
import { Statistics } from './components/Statistics'
import { Practice } from './components/Practice'
import { PasswordSettings } from './components/PasswordSettings'
import { DataExport } from './components/DataExport'
import { WordResources } from './components/WordResources'
import { DocumentChecker } from './components/DocumentChecker'
import { LanguageSettings } from './components/LanguageSettings'
import { WebsiteLanguageSettings } from './components/WebsiteLanguageSettings'
import { InstallWebApp, ReminderSettings } from './components/WebAppSettings'
import { ConnectedApps, OAuthConsent } from './components/ConnectedApps'
import { AppStatus } from './components/AppStatus'
import { AdminBillingPage, BillingNotice, BillingPage } from './components/Billing'
import type { BillingAccess } from '../shared/billing'
import { currentPushSubscription, installedWebApp } from './lib/pwa'
import { I18nProvider } from './i18n/I18n'
import { useI18n } from './i18n/context'

function removeAuthFragments() {
  const fragment = new URLSearchParams(window.location.hash.slice(1))
  if (fragment.has('setup') || fragment.has('reset')) {
    fragment.delete('setup')
    fragment.delete('reset')
    const url = new URL(window.location.href)
    url.hash = fragment.toString()
    window.history.replaceState(null, '', url)
  }
}

async function signOutAccount() {
  const subscription = await currentPushSubscription()
  if (subscription) { await api.removeReminder(subscription.endpoint); await subscription.unsubscribe() }
  await api.logout()
}

export default function App() {
  return <I18nProvider><Application /></I18nProvider>
}

function Application() {
  const { t, message } = useI18n()
  const [auth, setAuth] = useState<AuthState | null>(null)
  const [resetToken, setResetToken] = useState(() => new URLSearchParams(window.location.hash.slice(1)).get('reset'))
  const [error, setError] = useState('')
  const requests = useRef(0)
  const oauthRequest = new URLSearchParams(window.location.search).get('oauth_request')

  async function reconnect() {
    const generation = ++requests.current
    setError('')
    try { const state = await api.session(); if (generation === requests.current) setAuth(state) }
    catch (error) { if (generation === requests.current) setError(errorMessage(error)) }
  }

  useEffect(() => {
    let active = true
    removeAuthFragments()
    const hashChanged = () => {
      const token = new URLSearchParams(window.location.hash.slice(1)).get('reset')
      if (token !== null) setResetToken(token)
      removeAuthFragments()
    }
    const expired = () => {
      requests.current++
      setAuth({ authenticated: false, emailMigrationRequired: false, email: null })
      setError('Your session has ended. Please sign in again.')
    }
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      const generation = ++requests.current
      void api.session().then(state => { if (active && generation === requests.current) { setAuth(state); setError('') } })
        .catch(error => { if (active && generation === requests.current) setError(errorMessage(error)) })
    }
    refresh()
    window.addEventListener('auth-expired', expired)
    window.addEventListener('billing-restricted', refresh)
    window.addEventListener('focus', refresh)
    document.addEventListener('visibilitychange', refresh)
    const timer = window.setInterval(refresh, 30_000)
    window.addEventListener('hashchange', hashChanged)
    return () => { active = false; window.clearInterval(timer); window.removeEventListener('auth-expired', expired); window.removeEventListener('billing-restricted', refresh); window.removeEventListener('focus', refresh); document.removeEventListener('visibilitychange', refresh); window.removeEventListener('hashchange', hashChanged) }
  }, [])

  const signedOut = () => { requests.current++; setAuth({ authenticated: false, emailMigrationRequired: false, email: null, billingOffered: auth?.billingOffered }) }
  const signOut = async () => { await signOutAccount(); signedOut() }
  const path = window.location.pathname.replace(/\/$/, '')
  if (resetToken !== null) return <Auth key={resetToken} resetToken={resetToken} onRecoveryExit={() => { requests.current++; setError(''); setResetToken(null); setAuth({ authenticated: false, emailMigrationRequired: false, email: null }) }} onAuthenticated={state => { requests.current++; setError(''); setResetToken(null); setAuth(state) }} />
  if (!auth) return <main className="loading-screen"><Brand />{error ? <><p className="error" role="alert">{t('Could not connect to the Worttrainer server: {error}', { error: message(error) })}</p><button className="button primary" onClick={() => void reconnect()}>{t('Retry connection')}</button></> : <p role="status">{t('Opening your little word collection…')}</p>}</main>
  if (auth.authenticated && !auth.emailMigrationRequired) return <I18nProvider language={auth.websiteLanguage ?? 'en'}><FeaturesProvider value={auth.features ?? noFeatures}>{path === '/admin' ? <AdminBillingPage admin={auth.billingAdmin === true} /> : path === '/billing' || auth.billing?.allowed === false ? <BillingPage access={auth.billing} admin={auth.billingAdmin} signOut={signOut} /> : oauthRequest ? <OAuthConsent key={auth.email} requestId={oauthRequest} onComplete={redirect => window.location.assign(redirect)} onSwitchAccount={signOut} /> : <FamilyApp key={auth.email} billing={auth.billing} billingAdmin={auth.billingAdmin} onboardingRequired={auth.onboardingRequired === true} onFirstRunComplete={() => {
    requests.current++
    setAuth(current => current?.email === auth.email ? { ...current, onboardingRequired: false } : current)
  }} onSignedOut={signedOut} onWebsiteLanguageSaved={language => {
    requests.current++
    setAuth(current => current?.email === auth.email ? { ...current, websiteLanguage: language } : current)
  }} email={auth.email ?? ''} />}</FeaturesProvider></I18nProvider>
  return <>{error && <div className="auth-error error" role="alert">{message(error)}<button className="text-button" onClick={() => setError('')}>{t('Dismiss')}</button></div>}<Auth emailMigrationRequired={auth.emailMigrationRequired} billingOffered={auth.billingOffered} onAuthenticated={state => { requests.current++; setError(''); setAuth(state) }} /></>
}

function FamilyApp({ email, billing, billingAdmin, onboardingRequired, onFirstRunComplete, onSignedOut, onWebsiteLanguageSaved }: { email: string; billing?: BillingAccess; billingAdmin?: boolean; onboardingRequired: boolean; onFirstRunComplete: () => void; onSignedOut: () => void; onWebsiteLanguageSaved: (language: WebsiteLanguage) => void }) {
  const { t, message } = useI18n()
  const [tab, setTab] = useState<'home' | 'collection' | 'statistics' | 'settings'>('home')
  const [collectionView, setCollectionView] = useState<'words' | 'add'>('add')
  const [practiceActive, setPracticeActive] = useState(false)
  const documentEnabled = useFeature('document-check')
  const { words, wordLists, preferences, loading, error, refresh, saveLanguages } = useWords(tab)
  const [signingOut, setSigningOut] = useState(false)
  const [authError, setAuthError] = useState('')
  const [accountOpen, setAccountOpen] = useState(false)
  const accountMenu = useRef<HTMLDivElement>(null)
  const accountToggle = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const openPractice = (event: MessageEvent) => {
      if (event.data?.type === 'OPEN_PRACTICE') { setTab('home'); setAccountOpen(false) }
    }
    navigator.serviceWorker.addEventListener('message', openPractice)
    return () => navigator.serviceWorker.removeEventListener('message', openPractice)
  }, [])

  useEffect(() => {
    if (!accountOpen) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !accountMenu.current?.contains(event.target)) setAccountOpen(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setAccountOpen(false); accountToggle.current?.focus() }
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [accountOpen])

  async function signOut() {
    setSigningOut(true)
    setAuthError('')
    try {
      await signOutAccount()
      onSignedOut()
    }
    catch (error) { setAuthError(errorMessage(error)) }
    finally { setSigningOut(false) }
  }

  const pageTitle = t(tab === 'home' ? 'Home' : tab === 'collection' ? 'Collection' : tab === 'statistics' ? 'Progress' : 'Settings')
  const showPageTitle = tab === 'settings'

  return <div className="app-shell">
    {!practiceActive && <header className="site-header"><Brand /><div className="account" ref={accountMenu} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setAccountOpen(false) }}>
      <button ref={accountToggle} className="account-toggle" aria-label={t('Account menu')} title={email} aria-expanded={accountOpen} aria-controls="account-actions" onClick={() => setAccountOpen(previous => !previous)}><CircleUserRound /><ChevronDown size={16} /></button>
      {accountOpen && <div id="account-actions" className="account-panel" role="group" aria-label={t('Account')}>
        <p className="account-identity">{email}</p>
        {!onboardingRequired && <button onClick={() => { setTab('settings'); setAccountOpen(false) }}><Settings size={18} />{t('Settings')}</button>}
        {!onboardingRequired && !installedWebApp() && <button onClick={() => { setTab('settings'); setAccountOpen(false) }}><Download size={18} />{t('Install app')}</button>}
        {billing && billing.status !== 'free' && <a href="/billing">{t('Billing')}</a>}
        {billingAdmin && <a href="/admin">{t('Admin portal')}</a>}
        <button disabled={signingOut} onClick={() => void signOut()}><LogOut size={18} />{t(signingOut ? 'Signing out…' : 'Sign out')}</button>
      </div>}
    </div></header>}
    {!practiceActive && !onboardingRequired && <nav className="main-nav" aria-label={t('Main navigation')}><button aria-current={tab === 'home' ? 'page' : undefined} onClick={() => { setAccountOpen(false); setTab('home') }}>{t('Home')}</button><button aria-current={tab === 'collection' ? 'page' : undefined} onClick={() => { setAccountOpen(false); setTab('collection') }}>{t('Collection')}</button><button aria-current={tab === 'statistics' ? 'page' : undefined} onClick={() => { setAccountOpen(false); setTab('statistics') }}>{t('Progress')}</button></nav>}
    <main className={tab === 'settings' ? 'settings-page' : showPageTitle ? undefined : 'workspace-content'}>
      {!onboardingRequired && (showPageTitle ? <div className="page-heading"><h1>{pageTitle}</h1></div> : <h1 className="visually-hidden">{pageTitle}</h1>)}
      {billing && !practiceActive && <BillingNotice access={billing} />}
      {authError && <p className="error" role="alert">{t('Could not sign out: {error}', { error: message(authError) })}</p>}
      {error && <div className="error" role="alert">{error} <button className="text-button" disabled={loading} onClick={() => void refresh()}>{t('Retry loading')}</button></div>}
      {onboardingRequired ? <FirstRun onComplete={async () => {
        await refresh()
        setTab('home')
        onFirstRunComplete()
      }} /> : tab === 'settings' ? <div className="settings-layout">
        <nav className="settings-navigation" aria-label={t('Settings sections')}>
          <a href="#settings-languages">{t('Language preferences')}</a>
          <a href="#settings-device">{t('This device')}</a>
          <a href="#settings-connections">{t('Connected apps')}</a>
          <a href="#settings-account">{t('Account')}</a>
          <a href="#settings-status">{t('App status')}</a>
        </nav>
        <div className="settings-content">
          <div id="settings-languages" className="settings-group" role="group" aria-label={t('Language preferences')}>
            <WebsiteLanguageSettings onSaved={onWebsiteLanguageSaved} />
            {preferences ? <LanguageSettings preferences={preferences} onSave={saveLanguages} /> : !error && <p role="status">{t('Loading your languages…')}</p>}
          </div>
          <div id="settings-device" className="settings-group" role="group" aria-label={t('This device')}>
            <InstallWebApp />
            <ReminderSettings />
          </div>
          <div id="settings-connections" className="settings-group"><ConnectedApps /></div>
          <div id="settings-account" className="settings-group" role="group" aria-label={t('Account')}>
            <section className="settings-panel word-panel" aria-labelledby="account-title"><h2 id="account-title">{t('Account')}</h2><p className="settings-email">{email}</p><PasswordSettings /></section>
            <section className="settings-panel word-panel" aria-labelledby="export-title"><h2 id="export-title">{t('Your data')}</h2><DataExport /></section>
          </div>
          <div id="settings-status" className="settings-group"><AppStatus /></div>
        </div>
      </div> : !preferences ? !error && <p role="status">{t('Loading your languages…')}</p> : tab === 'collection' ? <div className="collection-workspace">
        <nav className="main-nav collection-navigation" aria-label={t('Collection sections')}>
          <button aria-current={collectionView === 'add' ? 'page' : undefined} onClick={() => setCollectionView('add')}><Plus size={18} aria-hidden="true" />{t('Add words')}</button>
          <button aria-current={collectionView === 'words' ? 'page' : undefined} onClick={() => setCollectionView('words')}><List size={18} aria-hidden="true" />{t('Your words')}</button>
        </nav>
        <div hidden={collectionView !== 'words'}><Collection words={words} loading={loading} refresh={refresh} preferences={preferences} /></div>
        <div className="collection-additions" hidden={collectionView !== 'add'}>
          <AddWord words={words} loading={loading} refresh={refresh} preferences={preferences} />
          {collectionView === 'add' && documentEnabled && <DocumentChecker key={preferences.enabled.join(',')} preferences={preferences} onUpdated={refresh} />}
          <WordResources words={words} wordLists={wordLists} preferences={preferences} onUpdated={refresh} />
        </div>
      </div> : tab === 'statistics' ? <Statistics words={words} preferences={preferences} loading={loading} refresh={refresh} onActiveChange={setPracticeActive} /> : <div className="home-actions">
        <Practice words={words} wordLists={wordLists} loading={loading} onUpdated={refresh} preferences={preferences} onActiveChange={setPracticeActive} />
        {!practiceActive && documentEnabled && <DocumentChecker key={preferences.enabled.join(',')} preferences={preferences} onUpdated={refresh} />}
      </div>}
    </main>
    {!practiceActive && <footer><span>{t('Little by little is a lot.')}</span><span>{t('Private spelling practice')}</span></footer>}
  </div>
}
