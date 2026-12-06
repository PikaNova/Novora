#requires -Version 5.1
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-full-install-' + [Guid]::NewGuid().ToString('N'))
$scripts = Join-Path $root 'scripts'
$install = Join-Path $root 'program'
$data = Join-Path $root 'data'
function Assert($Condition, $Description) { if (-not $Condition) { throw $Description }; Write-Output "PASS: $Description" }
New-Item -ItemType Directory -Force -Path $scripts, $install, $data | Out-Null
Copy-Item "$PSScriptRoot/operation-progress.ps1", "$PSScriptRoot/install-recovery.ps1", "$PSScriptRoot/prepare-install.ps1", "$PSScriptRoot/restore-install-services.ps1" $scripts
# These overrides live only in disposable copies. No SCM or HTTP call reaches the machine.
[IO.File]::AppendAllText((Join-Path $scripts 'operation-progress.ps1'), @'

$script:NovoraProductVersion = '2.8.4'
$script:NovoraPostgresVersion = '16.10'
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) return $null }
function Get-Service { param($Name, $ErrorAction) return [pscustomobject]@{Status=$global:NovoraFixtureServices[$Name]} }
function Get-Process { param($Name, $ErrorAction) return @() }
function Request-NovoraService($Name, $Action) {
  if ($Name -notin @('Novora','NovoraPostgreSQL')) { throw 'Unexpected service in fixture' }
  $global:NovoraFixtureServices[$Name] = if ($Action -eq 'start') { 'Running' } else { 'Stopped' }
}
function Wait-NovoraHealth { param($Port, $TimeoutSeconds) if ($global:NovoraFixtureFailHealth) { throw 'Simulated failed health' } }
'@, (New-Object Text.UTF8Encoding($false)))
$global:NovoraFixtureServices = @{Novora='Running'; NovoraPostgreSQL='Running'}
$global:NovoraFixtureFailHealth = $false
try {
  [IO.File]::WriteAllText((Join-Path $install 'package.json'), '{"version":"2.8.3"}')
  [IO.File]::WriteAllText((Join-Path $install 'active-version.json'), '{"version":"2.8.3","directory":"versions/2.8.3"}')
  New-Item -ItemType Directory -Path (Join-Path $install 'updater') | Out-Null
  [IO.File]::WriteAllText((Join-Path $install 'updater\NovoraUpdater.exe'), 'old updater')
  [IO.File]::WriteAllText((Join-Path $install 'updater\history.json'), 'retained history')
  [IO.File]::WriteAllText((Join-Path $install 'old.txt'), 'old program')
  [IO.File]::WriteAllText((Join-Path $install 'custom.txt'), 'user file')
  [IO.File]::WriteAllText((Join-Path $install 'uninstall.ps1'), 'old uninstall script')
  [IO.File]::WriteAllText((Join-Path $install 'unins000.exe'), 'installer-owned uninstaller')
  [IO.File]::WriteAllText((Join-Path $install 'payload-files.json'), '["package.json","old.txt","payload-files.json"]')
  [IO.File]::WriteAllText((Join-Path $scripts 'payload-files.json'), '["package.json","new.txt","uninstall.ps1","updater/NovoraUpdater.exe","payload-files.json"]')
  New-Item -ItemType Directory -Path (Join-Path $data 'postgres-data') | Out-Null
  [IO.File]::WriteAllText((Join-Path $data 'postgres-data\sentinel'), 'retained database')
  & "$scripts/prepare-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld
  $journalPath = Join-Path $data 'config\windows-install-state.json'
  $journal = [IO.File]::ReadAllText($journalPath) | ConvertFrom-Json
  Assert ($journal.phase -eq 'snapshot-ready' -and $journal.attemptId) 'install journal records protected snapshot phase and attempt'
  Assert ($global:NovoraFixtureServices.Novora -eq 'Stopped') 'preparation stops owned services after snapshot protection'
  $retryRejected = $false
  try { & "$scripts/prepare-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld } catch { $retryRejected = $true }
  Assert $retryRejected 'retry cannot overwrite original running state'
  $statePath = Join-Path $data 'config\windows-install-recovery.json'
  $originalState = [IO.File]::ReadAllText($statePath)
  $otherAttempt = $originalState | ConvertFrom-Json
  $otherAttempt.recoverySource = 'C:\another-install-attempt'
  [IO.File]::WriteAllText($statePath, ($otherAttempt | ConvertTo-Json -Depth 4))
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -Rollback -CurrentAttemptOnly -LockAlreadyHeld
  Assert ((Test-Path $statePath) -and $global:NovoraFixtureServices.Novora -eq 'Stopped') 'failed preflight cannot consume an earlier installation recovery record'
  [IO.File]::WriteAllText($statePath, $originalState)
  [IO.File]::WriteAllText((Join-Path $install 'package.json'), '{"version":"2.8.4"}')
  [IO.File]::WriteAllText((Join-Path $install 'new.txt'), 'new program')
  [IO.File]::WriteAllText((Join-Path $install 'stranded.novora-0123456789abcdef0123456789abcdef.previous'), 'partial switch')
  [IO.File]::WriteAllText((Join-Path $install 'uninstall.ps1'), 'new uninstall script')
  Copy-Item (Join-Path $scripts 'payload-files.json') $install -Force
  $global:NovoraFixtureFailHealth = $true
  $rejected = $false
  try { & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld } catch { $rejected = $true }
  Assert $rejected 'failed new health retains recovery state'
  $global:NovoraFixtureFailHealth = $false
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -Rollback -LockAlreadyHeld
  $journal = [IO.File]::ReadAllText($journalPath) | ConvertFrom-Json
  Assert ($journal.phase -eq 'rolled-back' -and $journal.attemptId) 'rollback journal records terminal recovery phase'
  Assert (([IO.File]::ReadAllText((Join-Path $install 'package.json')) | ConvertFrom-Json).version -eq '2.8.3') 'rollback restores old payload'
  Assert (Test-Path (Join-Path $install 'active-version.json')) 'rollback restores independent active version'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'updater\NovoraUpdater.exe')) -eq 'old updater') 'old updater restored'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'updater\history.json')) -eq 'retained history') 'updater history retained'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'uninstall.ps1')) -eq 'old uninstall script') 'application uninstall script is included in snapshot'
  Assert (-not (Test-Path (Join-Path $install 'new.txt'))) 'rollback removes only new managed files'
  Assert (-not (Test-Path (Join-Path $install 'stranded.novora-0123456789abcdef0123456789abcdef.previous'))) 'rollback removes only recognized deployment temporary files'
  Assert ($global:NovoraFixtureServices.Novora -eq 'Running') 'rollback restores original running service'
  & "$scripts/prepare-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld
  [IO.File]::WriteAllText((Join-Path $install 'package.json'), '{"version":"2.8.4"}')
  [IO.File]::WriteAllText((Join-Path $install 'new.txt'), 'new program')
  Copy-Item (Join-Path $scripts 'payload-files.json') $install -Force
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld
  Assert (-not (Test-Path (Join-Path $install 'active-version.json'))) 'full install switches from active update to root payload'
  Assert (([IO.File]::ReadAllText((Join-Path $install 'package.json')) | ConvertFrom-Json).version -eq '2.8.4') 'successful commit retains the new application manifest'
  Assert (-not (Test-Path (Join-Path $install 'old.txt'))) 'obsolete manifest-owned file removed'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'custom.txt')) -eq 'user file') 'unknown user file preserved'
  Assert ([IO.File]::ReadAllText((Join-Path $data 'postgres-data\sentinel')) -eq 'retained database') 'database directory untouched by commit and rollback'
  Assert (-not (Test-Path (Join-Path $data 'config\windows-install-recovery.json'))) 'successful installation clears recovery marker'
  $journal = [IO.File]::ReadAllText($journalPath) | ConvertFrom-Json
  Assert ($journal.phase -eq 'completed') 'successful installation records completed journal phase'
  . "$scripts/operation-progress.ps1"
  Assert ((Get-NovoraPostgresMajorFromVersionOutput 'postgres (PostgreSQL) 16.10') -eq '16') 'PostgreSQL CLI version output with parenthesized product name is parsed'
  Assert ((Get-NovoraPostgresMajorFromVersionOutput 'postgres (PostgreSQL) 16.10 (Homebrew)') -eq '16') 'PostgreSQL CLI version output with build suffix is parsed'
  Assert (-not (Get-NovoraPostgresMajorFromVersionOutput 'postgres version unavailable')) 'unrecognized PostgreSQL CLI version output is rejected'
  [IO.File]::WriteAllText((Join-Path $data 'postgres-data\PG_VERSION'), '15')
  $rejected = $false
  try { Assert-NovoraPostgresMajor $install $data } catch { $rejected = $true }
  Assert $rejected 'cross-major PostgreSQL overwrite blocked'
  . "$scripts/install-recovery.ps1"
  $rejected = $false
  try { Resolve-NovoraPayloadFile $install '..\outside.txt' } catch { $rejected = $true }
  Assert $rejected 'manifest cannot escape installation directory'
  Write-Output 'FULL INSTALL SMOKE PASS (SCM and health mocked; disposable program/data directories)'
} finally {
  Remove-Variable NovoraFixtureServices,NovoraFixtureFailHealth -Scope Global -ErrorAction SilentlyContinue
  Write-Output "Retained fixtures: $root"
}
