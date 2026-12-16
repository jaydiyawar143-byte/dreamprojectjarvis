# JARVIS Desktop Agent backend setup
# Run from PowerShell 7 in the repository root:
#   pwsh -NoProfile -ExecutionPolicy Bypass -File .\Enable-Jarvis-DesktopAgent.ps1
#
# This script:
# - preserves and backs up the existing .env
# - creates a P-256 PKCS#8 DER private key if one is not already configured
# - enables the Desktop Agent API and sets the minimum Windows build to 26200
# - recreates ONLY the Docker Compose API service and checks its health/config
#
# It does NOT configure HTTPS or touch the web/Postgres containers.

$ErrorActionPreference = "Stop"

function Stop-Setup([string]$Message) {
    Write-Host "`nSTOP: $Message" -ForegroundColor Red
    exit 1
}

if ($PSVersionTable.PSVersion.Major -lt 7) {
    Stop-Setup "Run this script with PowerShell 7 (pwsh), not Windows PowerShell 5.1."
}

$repo = (Get-Location).Path
if (-not (Test-Path (Join-Path $repo "docker-compose.yml"))) {
    Stop-Setup "Run this script from the JARVIS repository root (the folder containing docker-compose.yml)."
}
$envPath = Join-Path $repo ".env"
if (-not (Test-Path $envPath)) {
    Stop-Setup ".env was not found. No files were changed."
}

# Do not write secrets into a file that Git may track.
$ignored = & git -C $repo check-ignore -q .env
if ($LASTEXITCODE -ne 0) {
    Stop-Setup ".env is not confirmed Git-ignored. Add it to .gitignore before continuing."
}

# Require the existing encryption key; never create/replace it here.
$contents = [System.IO.File]::ReadAllText($envPath)
$encMatch = [regex]::Match($contents, '(?m)^\s*JARVIS_ENCRYPTION_KEY\s*=\s*(.*?)\s*$')
if (-not $encMatch.Success -or [string]::IsNullOrWhiteSpace($encMatch.Groups[1].Value.Trim('"').Trim("'"))) {
    Stop-Setup "JARVIS_ENCRYPTION_KEY is missing/blank in .env. No files were changed."
}

# Ensure this machine meets the selected minimum build (26200 = Windows 11 25H2 baseline).
$os = Get-CimInstance Win32_OperatingSystem
$build = [int]$os.BuildNumber
$minimumBuild = 26200
if ($build -lt $minimumBuild) {
    Stop-Setup "This machine reports Windows build $build, below the configured minimum $minimumBuild. No files were changed."
}

# Confirm Docker Compose can see the API service before changing .env.
& docker compose config --services | Out-Null
if ($LASTEXITCODE -ne 0) {
    Stop-Setup "Docker Compose configuration check failed. No files were changed."
}

# Back up .env before editing. The backup contains secrets; keep it private.
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$backupPath = "$envPath.backup-desktop-agent-$stamp"
Copy-Item -LiteralPath $envPath -Destination $backupPath

# Read existing key if present. Do not rotate or overwrite an existing key.
$keyMatch = [regex]::Match($contents, '(?m)^\s*DESKTOP_AGENT_COMMAND_SIGNING_KEY\s*=\s*(.*?)\s*$')
$signingKey = if ($keyMatch.Success) { $keyMatch.Groups[1].Value.Trim().Trim('"').Trim("'") } else { "" }

if ([string]::IsNullOrWhiteSpace($signingKey)) {
    $ecdsa = [System.Security.Cryptography.ECDsa]::Create()
    if ($null -eq $ecdsa) {
        Stop-Setup "Windows/.NET could not create an ECDSA provider. No .env changes were made."
    }
    try {
        $curve = [System.Security.Cryptography.ECCurve]::CreateFromFriendlyName("nistP256")
        if ($null -eq $curve -or [string]::IsNullOrWhiteSpace($curve.Oid.Value)) {
            throw "The .NET cryptography provider did not resolve the nistP256 curve."
        }
        $ecdsa.GenerateKey($curve)
        # PKCS#8 DER matches: openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -outform DER
        $signingKey = [Convert]::ToBase64String($ecdsa.ExportPkcs8PrivateKey())
    }
    catch {
        Stop-Setup "P-256 key generation failed: $($_.Exception.Message). No .env changes were made."
    }
    finally {
        if ($null -ne $ecdsa) { $ecdsa.Dispose() }
    }
}

# Update one key at a time; preserve unrelated .env lines and remove duplicate definitions.
$updates = [ordered]@{
    "DESKTOP_AGENT_ENABLED" = "true"
    "DESKTOP_AGENT_COMMAND_SIGNING_KEY" = $signingKey
    "DESKTOP_AGENT_MIN_WINDOWS_BUILD" = "$minimumBuild"
}
$lines = [System.Collections.Generic.List[string]]::new()
foreach ($line in ($contents -split "\r?\n")) {
    $lines.Add($line)
}
foreach ($name in $updates.Keys) {
    $pattern = '^\s*' + [regex]::Escape($name) + '\s*='
    for ($i = $lines.Count - 1; $i -ge 0; $i--) {
        if ($lines[$i] -match $pattern) { $lines.RemoveAt($i) }
    }
    $lines.Add("$name=$($updates[$name])")
}
$newContents = ($lines -join [Environment]::NewLine).TrimEnd() + [Environment]::NewLine
[System.IO.File]::WriteAllText(
    $envPath,
    $newContents,
    [System.Text.UTF8Encoding]::new($false)
)

Write-Host "Updated .env. Private signing key was not displayed." -ForegroundColor Green
Write-Host "Backup: $backupPath"
Write-Host "Minimum Windows build configured: $minimumBuild"
Write-Host "`nThe next step recreates ONLY the API container. Web and PostgreSQL are not restarted."
$answer = Read-Host "Proceed with API container recreation now? Type YES to continue"
if ($answer -cne "YES") {
    Write-Host "Configuration saved; API was not restarted. Run 'docker compose up -d --no-deps --force-recreate api' when ready."
    exit 0
}

& docker compose up -d --no-deps --force-recreate api
if ($LASTEXITCODE -ne 0) {
    Stop-Setup "API container recreation failed. .env and its backup are preserved."
}

Write-Host "`nWaiting for API health (up to 120 seconds)..."
$healthy = $false
for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Seconds 5
    $status = & docker inspect --format '{{.State.Health.Status}}' jarvis-docker-api 2>$null
    if ($LASTEXITCODE -eq 0 -and "$status".Trim() -eq "healthy") {
        $healthy = $true
        break
    }
}
if (-not $healthy) {
    Write-Host "API did not report healthy within 120 seconds. Recent logs:" -ForegroundColor Yellow
    & docker compose logs --tail 80 api
    Stop-Setup "Review the API logs above. Do not generate another signing key; the current key is stored in .env."
}

Write-Host "`nRuntime configuration (secret values are never shown):"
& docker compose exec -T api node -e "for (const k of ['DESKTOP_AGENT_ENABLED','DESKTOP_AGENT_COMMAND_SIGNING_KEY','DESKTOP_AGENT_MIN_WINDOWS_BUILD','DESKTOP_AGENT_MIN_VERSION','JARVIS_ENCRYPTION_KEY']) { const v=process.env[k]; console.log(k+' = '+(v ? (k.includes('KEY') ? 'SET' : v) : 'NOT SET')); }"
Write-Host "`nDesktop Agent startup log entries:"
& docker compose logs --since 5m api 2>&1 | Select-String -Pattern "desktop_agent_enabled|desktop_agent_disabled" | Select-Object -Last 10

Write-Host "`nBackend setup finished. HTTPS pairing is still a separate required step; this script does not bypass or weaken TLS." -ForegroundColor Green
