<#
.SYNOPSIS
Connect Worttrainer subscription billing in production to Stripe (sandbox or live).
.DESCRIPTION
Uses the Property Management billing key by default (read over SSH from its deployment and never
printed), or prompts for a key with -PromptForKey. Then:
  1. maps the feature pack (-Pack, default base) to the active Price with lookup key
     worttrainer_monthly (base) or worttrainer_<pack>_monthly (or -PriceId); with -MonthlyAmount it
     creates the pack's Product and Price when none exists yet. Existing prices are never changed;
     the pack's previous Price IDs stay configured after the new one for existing subscriptions,
  2. reuses or creates the Worttrainer Customer Portal configuration,
  3. (re)creates the webhook endpoint and obtains its signing secret,
  4. writes the key, signing secret and IDs into /etc/worttrainer.env inside the container over SSH
     stdin (backup first, owner and mode preserved), restarts worttrainer.service and rolls back
     automatically if it does not become healthy,
  5. verifies that the public webhook endpoint rejects an unsigned request.
Rerunning is safe. Existing accounts stay free; only accounts created after enabling get a trial.
.EXAMPLE
.\scripts\setup-stripe.ps1 -AllowLive -MonthlyAmount 4.90 -EnableBilling
.EXAMPLE
.\scripts\setup-stripe.ps1 -PromptForKey -PriceId price_...
.EXAMPLE
.\scripts\setup-stripe.ps1 -Pack photo-check -ProductName 'Worttrainer Photo check' -MonthlyAmount 2
#>
[CmdletBinding()]
param(
    [ValidatePattern('^[a-z][a-z0-9-]{0,31}$')][string]$Pack = 'base',
    [string]$ProductName,
    [string]$PriceId,
    [decimal]$MonthlyAmount,
    [ValidatePattern('^[a-z]{3}$')][string]$Currency = 'eur',
    [switch]$EnableBilling,
    [switch]$AllowLive,
    [switch]$PromptForKey,
    [string]$PmsEnvFile = (Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'property-management-system\.env.prod'),
    [string]$ProxmoxHost = 'root@192.168.10.3',
    [ValidateRange(100, 999999)][int]$ContainerId = 114,
    [string]$PublicUrl = 'https://words.gsconsult.saurers.com'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
# Matches the API version pinned by the installed stripe SDK.
$StripeApiVersion = '2026-08-26.dahlia'
$LookupKey = if ($Pack -eq 'base') { 'worttrainer_monthly' } else { "worttrainer_$($Pack)_monthly" }
# Must match priceVariable in server/billing.ts.
$PriceVariable = if ($Pack -eq 'base') { 'WORTTRAINER_STRIPE_PRICE_ID' } else { 'WORTTRAINER_STRIPE_PRICE_ID_' + $Pack.ToUpperInvariant().Replace('-', '_') }
if (-not $ProductName) { $ProductName = if ($Pack -eq 'base') { 'Worttrainer' } else { "Worttrainer $Pack" } }
$Tag = 'subscription-billing'
$WebhookEvents = @('checkout.session.completed', 'invoice.paid', 'invoice.payment_failed',
    'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
    'customer.subscription.paused', 'customer.subscription.resumed')

if ($ProxmoxHost -notmatch '^[A-Za-z0-9_-]+@[A-Za-z0-9.:-]+$') { throw 'Invalid -ProxmoxHost.' }
if ($PublicUrl -notmatch '^https://[A-Za-z0-9.-]+$') { throw 'Invalid -PublicUrl.' }
if ($PSBoundParameters.ContainsKey('MonthlyAmount') -and $MonthlyAmount -le 0) { throw '-MonthlyAmount must be positive.' }
$WebhookUrl = "$PublicUrl/api/billing/stripe/webhook"
$SshOptions = @('-o', 'ConnectTimeout=20', '-o', 'ConnectionAttempts=3', '-o', 'StrictHostKeyChecking=yes', '-o', 'NumberOfPasswordPrompts=1')

function Read-PmsKey {
    if (-not (Test-Path -LiteralPath $PmsEnvFile)) { throw "Missing $PmsEnvFile. Pass -PromptForKey to enter the key instead." }
    $Config = @{}
    foreach ($Line in Get-Content -LiteralPath $PmsEnvFile) {
        if ($Line -match '^\s*(DEPLOYMENT_[A-Z_]+)\s*=\s*(.*?)\s*$') { $Config[$Matches[1]] = $Matches[2].Trim('"', "'") }
    }
    if ($Config['DEPLOYMENT_SERVER'] -notmatch '^[a-zA-Z0-9.:-]+$' -or $Config['DEPLOYMENT_USER'] -notmatch '^[a-zA-Z0-9_-]+$' -or
        $Config['DEPLOYMENT_PATH'] -notmatch '^/[A-Za-z0-9_./-]+$') { throw 'Unsafe or incomplete Property Management deployment configuration.' }
    $Options = $SshOptions
    if ($Config['DEPLOYMENT_KEY_PATH']) { $Options += @('-i', $Config.DEPLOYMENT_KEY_PATH, '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey') }
    if ($Config['DEPLOYMENT_PORT']) { $Options += @('-p', $Config.DEPLOYMENT_PORT) }
    Write-Host "Reading the Property Management Stripe key from $($Config.DEPLOYMENT_SERVER)..."
    $Key = ssh @Options "$($Config.DEPLOYMENT_USER)@$($Config.DEPLOYMENT_SERVER)" "sed -n 's/^PMS_WORKSPACE_STRIPE_SECRET_KEY=//p' '$($Config.DEPLOYMENT_PATH)/backend/.env' | tail -n 1"
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the Property Management Stripe key over SSH.' }
    return ([string]$Key).Trim().Trim('"', "'")
}

if ($PromptForKey) {
    $Secure = Read-Host 'Stripe secret key (sk_test_... for sandbox; input hidden)' -AsSecureString
    $Bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    try { $SecretKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($Bstr).Trim() } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($Bstr) }
} else { $SecretKey = Read-PmsKey }
if ($SecretKey -notmatch '^sk_(test|live)_[A-Za-z0-9]+$') { throw 'A standard Stripe secret key (sk_test_... or sk_live_...) is required; it must be allowed to manage products, prices, portal configurations and webhooks.' }
$Live = $SecretKey.StartsWith('sk_live_')
if ($Live -and -not $AllowLive) { throw 'This is a live key. Rerun with -AllowLive to connect live billing.' }
$Mode = if ($Live) { 'live' } else { 'test' }

function Invoke-Stripe {
    param([string]$Method, [string]$Path, [object[]]$Fields = @(), [string]$IdempotencyKey)
    $Pairs = for ($i = 0; $i -lt $Fields.Count; $i += 2) { [Uri]::EscapeDataString([string]$Fields[$i]) + '=' + [Uri]::EscapeDataString([string]$Fields[$i + 1]) }
    $Body = $Pairs -join '&'
    $Uri = "https://api.stripe.com/v1/$Path"
    if ($Method -eq 'GET' -and $Body) { $Uri += "?$Body"; $Body = $null }
    $Headers = @{ Authorization = "Bearer $SecretKey"; 'Stripe-Version' = $StripeApiVersion }
    if ($IdempotencyKey) { $Headers['Idempotency-Key'] = $IdempotencyKey }
    try {
        if ($Body) { return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $Headers -ContentType 'application/x-www-form-urlencoded' -Body $Body }
        return Invoke-RestMethod -Method $Method -Uri $Uri -Headers $Headers
    } catch {
        $Message = $_.Exception.Message
        if ($_.ErrorDetails -and $_.ErrorDetails.Message) { try { $Message = ($_.ErrorDetails.Message | ConvertFrom-Json).error.message } catch { } }
        throw "Stripe $Method /$Path failed: $Message"
    }
}

function Get-Pack($Object) {
    $Property = $Object.metadata.PSObject.Properties['worttrainer_pack']
    if ($Property) { return [string]$Property.Value }
    return 'base'
}

function Test-Tagged($Object) {
    $Property = $Object.metadata.PSObject.Properties['worttrainer']
    return $Property -and $Property.Value -eq $Tag
}

Write-Host "Connecting $Mode-mode Stripe to $PublicUrl"
$Account = Invoke-Stripe GET 'account'
Write-Host "Stripe account: $($Account.id) ($(if ($Account.settings.dashboard.display_name) { $Account.settings.dashboard.display_name } else { 'unnamed' }))"

if ($PriceId) {
    $Price = Invoke-Stripe GET "prices/$([Uri]::EscapeDataString($PriceId))"
} else {
    $Price = @((Invoke-Stripe GET 'prices' @('lookup_keys[]', $LookupKey, 'active', 'true')).data) | Select-Object -First 1
    if (-not $Price) {
        if (-not $PSBoundParameters.ContainsKey('MonthlyAmount')) {
            throw "No active Stripe price with lookup key $LookupKey. Pass -MonthlyAmount to create the Worttrainer product and monthly price, or -PriceId to use an existing one."
        }
        $Cents = [int][Math]::Round($MonthlyAmount * 100, [MidpointRounding]::AwayFromZero)
        $Product = @((Invoke-Stripe GET 'products' @('active', 'true', 'limit', '100')).data | Where-Object { (Test-Tagged $_) -and (Get-Pack $_) -eq $Pack }) | Select-Object -First 1
        if (-not $Product) {
            $Product = Invoke-Stripe POST 'products' @('name', $ProductName, 'description', "$ProductName monthly subscription",
                'metadata[worttrainer]', $Tag, 'metadata[worttrainer_pack]', $Pack) -IdempotencyKey "worttrainer-product-$Mode-$Pack"
            Write-Host "Created product $($Product.id) ($ProductName)"
        } else { Write-Host "Reusing product $($Product.id) ($($Product.name))" }
        $Price = Invoke-Stripe POST 'prices' @('product', $Product.id, 'currency', $Currency.ToLowerInvariant(), 'unit_amount', $Cents,
            'recurring[interval]', 'month', 'recurring[interval_count]', '1', 'recurring[usage_type]', 'licensed',
            'lookup_key', $LookupKey, 'nickname', "$ProductName monthly", 'metadata[worttrainer]', $Tag, 'metadata[worttrainer_pack]', $Pack) `
            -IdempotencyKey "worttrainer-price-$Mode-$Pack-$Currency-$Cents"
        Write-Host ("Created monthly price {0}: {1:N2} {2}" -f $Price.id, $MonthlyAmount, $Currency.ToUpperInvariant())
    }
}
if (-not $Price.active -or $Price.type -ne 'recurring' -or $Price.recurring.interval -ne 'month' -or $Price.recurring.interval_count -ne 1 -or
    $Price.recurring.usage_type -ne 'licensed' -or $Price.billing_scheme -ne 'per_unit' -or -not $Price.unit_amount -or [bool]$Price.livemode -ne $Live) {
    throw "Price $($Price.id) must be an active, licensed, per-unit, fixed monthly $Mode-mode price."
}
Write-Host ("Feature pack $Pack maps to {0} ({1:N2} {2})" -f $Price.id, ($Price.unit_amount / 100), ([string]$Price.currency).ToUpperInvariant())

$Portal = @((Invoke-Stripe GET 'billing_portal/configurations' @('active', 'true', 'limit', '100')).data | Where-Object { Test-Tagged $_ }) | Select-Object -First 1
if (-not $Portal) {
    $Portal = Invoke-Stripe POST 'billing_portal/configurations' @(
        'name', 'Worttrainer billing', 'metadata[worttrainer]', $Tag, 'default_return_url', "$PublicUrl/billing",
        'features[invoice_history][enabled]', 'true', 'features[payment_method_update][enabled]', 'true',
        'features[subscription_cancel][enabled]', 'true', 'features[subscription_cancel][mode]', 'at_period_end',
        'features[subscription_cancel][proration_behavior]', 'none', 'features[subscription_update][enabled]', 'false',
        'features[customer_update][enabled]', 'false')
    Write-Host "Created Customer Portal configuration $($Portal.id)"
} else { Write-Host "Reusing Customer Portal configuration $($Portal.id)" }

# Stripe reveals a signing secret only at creation, so an existing endpoint for this URL is replaced.
foreach ($Endpoint in @((Invoke-Stripe GET 'webhook_endpoints' @('limit', '100')).data | Where-Object { $_.url -eq $WebhookUrl })) {
    Invoke-Stripe DELETE "webhook_endpoints/$($Endpoint.id)" | Out-Null
    Write-Host "Replaced existing webhook endpoint $($Endpoint.id)"
}
$WebhookFields = @('url', $WebhookUrl, 'api_version', $StripeApiVersion, 'description', 'Worttrainer subscription billing', 'metadata[worttrainer]', $Tag)
foreach ($Event in $WebhookEvents) { $WebhookFields += @('enabled_events[]', $Event) }
$Webhook = Invoke-Stripe POST 'webhook_endpoints' $WebhookFields
if ($Webhook.secret -notmatch '^whsec_') { throw 'Stripe did not return a webhook signing secret.' }
Write-Host "Created webhook endpoint $($Webhook.id) -> $WebhookUrl"

$Set = [ordered]@{
    WORTTRAINER_STRIPE_SECRET_KEY = $SecretKey
    WORTTRAINER_STRIPE_WEBHOOK_SECRET = $Webhook.secret
    WORTTRAINER_STRIPE_PORTAL_CONFIGURATION_ID = $Portal.id
}
if ($EnableBilling) { $Set.BILLING_ENABLED = 'true' }
$Payload = @{ set = $Set; prepend = @{ $PriceVariable = $Price.id } } | ConvertTo-Json -Compress

# Runs inside the container; reads the new values from stdin so secrets never appear in a command line.
$Updater = @'
const fs = require('fs'), { execFileSync } = require('child_process')
const file = '/etc/worttrainer.env'
const { set, prepend = {} } = JSON.parse(fs.readFileSync(0, 'utf8'))
const original = fs.readFileSync(file, 'utf8'), stat = fs.statSync(file)
const current = name => { const m = original.match(new RegExp('^' + name + '=(.*)$', 'm')); return m ? m[1].trim() : '' }
// A pack's new Price goes first (used for Checkout); earlier Prices stay recognized for existing subscriptions.
for (const [k, v] of Object.entries(prepend)) set[k] = [v, ...current(k).split(',').map(id => id.trim()).filter(id => id && id !== v)].join(',')
for (const [k, v] of Object.entries(set)) if (!/^[A-Z_]+$/.test(k) || /[\r\n]/.test(v)) throw new Error('Invalid setting ' + k)
const write = (path, text) => { fs.writeFileSync(path + '.tmp', text, { mode: stat.mode & 0o777 }); fs.chownSync(path + '.tmp', stat.uid, stat.gid); fs.chmodSync(path + '.tmp', stat.mode & 0o777); fs.renameSync(path + '.tmp', path) }
const backup = file + '.bak-' + new Date().toISOString().replace(/\D/g, '').slice(0, 14)
fs.copyFileSync(file, backup); fs.chmodSync(backup, 0o600)
const lines = original.replace(/\n$/, '').split('\n'), seen = new Set()
const next = lines.map(line => { const m = /^([A-Z_][A-Z0-9_]*)=/.exec(line); if (m && m[1] in set) { seen.add(m[1]); return m[1] + '=' + set[m[1]] } return line })
for (const [k, v] of Object.entries(set)) if (!seen.has(k)) next.push(k + '=' + v)
write(file, next.join('\n') + '\n')
const healthy = () => { for (let i = 0; i < 30; i++) { execFileSync('sleep', ['2']); try { execFileSync('curl', ['-fsS', '-m', '5', 'http://127.0.0.1:3000/api/health'], { stdio: 'ignore' }); return true } catch {} } return false }
execFileSync('systemctl', ['restart', 'worttrainer.service'])
if (!healthy()) {
  write(file, original); execFileSync('systemctl', ['restart', 'worttrainer.service'])
  console.error('worttrainer.service did not become healthy; restored the previous configuration (backup ' + backup + ').'); process.exit(1)
}
console.log('Updated ' + Object.keys(set).join(', ') + ' in ' + file + ' (backup ' + backup + ') and restarted worttrainer.service.')
'@
$Encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Updater))
$RemoteCommand = "pct exec $ContainerId -- node -e 'eval(Buffer.from(process.argv[1], process.argv[2]).toString())' $Encoded base64"
Write-Host "Updating /etc/worttrainer.env in container $ContainerId over SSH (secrets are sent on stdin)..."
$Payload | ssh @SshOptions $ProxmoxHost $RemoteCommand
if ($LASTEXITCODE -ne 0) { throw "Remote environment update failed (exit code $LASTEXITCODE). Stripe objects were created; rerunning is safe." }
$SecretKey = $null; $Payload = $null; $Set = $null

Write-Host 'Checking that the public webhook endpoint accepts the configuration...'
# 400 = billing enabled and configured; 404 = billing disabled (settings stored only).
$Expected = if ($EnableBilling) { @(400) } else { @(400, 404) }
$Deadline = (Get-Date).AddSeconds(60)
do {
    try { $Response = Invoke-WebRequest -UseBasicParsing -Method POST -Uri $WebhookUrl -ContentType 'application/json' -Body '{}' -Headers @{ 'Stripe-Signature' = 't=0,v1=invalid' } -TimeoutSec 10; $Code = [int]$Response.StatusCode }
    catch { $Code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { 0 } }
    if ($Code -notin $Expected) { Start-Sleep -Seconds 3 }
} while ($Code -notin $Expected -and (Get-Date) -lt $Deadline)
if ($Code -notin $Expected) { throw "Webhook endpoint returned HTTP $Code for an unsigned request (expected $($Expected -join ' or ')); check journalctl -u worttrainer in CT $ContainerId." }
if ($Code -eq 404) { Write-Host "Done. Stripe $Mode-mode settings are stored; Worttrainer billing is still disabled (rerun with -EnableBilling)." }
else { Write-Host "Done. Stripe $Mode mode is connected and billing is enabled; unsigned webhook requests are rejected (HTTP 400) as expected." }
