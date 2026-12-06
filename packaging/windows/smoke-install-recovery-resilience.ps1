#requires -Version 5.1
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-install-recovery-' + [Guid]::NewGuid().ToString('N'))
$scripts = Join-Path $root 'scripts'
$install = Join-Path $root 'program'
$data = Join-Path $root 'data'
function Assert($Condition, $Description) { if (-not $Condition) { throw $Description }; Write-Output "PASS: $Description" }
New-Item -ItemType Directory -Force -Path $scripts, $install, $data, (Join-Path $data 'postgres-data') | Out-Null
Copy-Item "$PSScriptRoot/operation-progress.ps1", "$PSScriptRoot/install-recovery.ps1", "$PSScriptRoot/prepare-install.ps1", "$PSScriptRoot/restore-install-services.ps1" $scripts
[IO.File]::WriteAllText((Join-Path $install 'app.txt'), 'old program')
[IO.File]::WriteAllText((Join-Path $data 'postgres-data\PG_VERSION'), '16')
[IO.File]::WriteAllText((Join-Path $data 'config-placeholder'), '')

# Overrides are confined to the copied operation-progress helper and never replace
# the machine's service, process, database, or filesystem APIs.
[IO.File]::AppendAllText((Join-Path $scripts 'operation-progress.ps1'), @'

if (-not (Get-Variable NovoraFixtureServices -Scope Global -ErrorAction SilentlyContinue)) {
  $global:NovoraFixtureServices = @{ Novora = 'Stopped'; NovoraPostgreSQL = 'Stopped' }
  $global:NovoraFixtureBackupStarted = $false
}
function Enter-NovoraMaintenance { return $null }
function Assert-NovoraUpdateReady { }
function Assert-NovoraFullInstall { }
function Assert-NovoraServicePath { }
function Get-NovoraProductVersion { return '2.8.4' }
function Get-NovoraPayloadFiles { return @('app.txt') }
function Resolve-NovoraPayloadFile([string]$Root, [string]$Name) { return (Join-Path $Root $Name) }
function Copy-NovoraPayloadFiles([string]$Source, [string]$Destination, [string[]]$Names) {
  foreach ($name in $Names) { New-Item -ItemType Directory -Force -Path $Destination | Out-Null; Copy-Item (Join-Path $Source $name) (Join-Path $Destination $name) -Force }
}
function Get-Service { param([string]$Name, [string]$ErrorAction) return [pscustomobject]@{ Status = $global:NovoraFixtureServices[$Name] } }
function Get-Process { param([string]$Name, [string]$ErrorAction) return @() }
function Request-NovoraService { param([string]$Name, [string]$Action); if ($Action -eq 'start' -and $global:NovoraFixtureServices[$Name] -eq 'StartPending') { throw 'duplicate service start request' }; $global:NovoraFixtureServices[$Name] = if ($Action -eq 'start') { 'Running' } else { 'Stopped' } }
function Wait-NovoraService { param([string]$Name, [string]$State); if ($global:NovoraFixtureServices[$Name] -eq 'StartPending' -and $State -eq 'Running') { $global:NovoraFixtureServices[$Name] = 'Running' }; if ($global:NovoraFixtureServices[$Name] -ne $State) { throw "fixture service did not reach $State" } }
function Wait-NovoraHealth { }
function Assert-NovoraPostgresMajor { }
function Invoke-NovoraPreInstallBackup { $global:NovoraFixtureBackupStarted = $true; $global:NovoraFixtureServices.NovoraPostgreSQL = 'Running'; throw 'simulated backup process termination' }
function Write-NovoraProgress { }
'@, (New-Object Text.UTF8Encoding($false)))

try {
  # A stopped database is temporarily started by the backup path, then the worker
  # fails. The persisted marker must drive it back to Stopped without touching files.
  $failed = $false
  try { & "$scripts/prepare-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld } catch { $failed = $true }
  Assert $failed 'backup interruption is surfaced as a failed preparation'
  $statePath = Join-Path $data 'config\windows-install-recovery.json'
  Assert ((Test-Path $statePath) -and $global:NovoraFixtureBackupStarted) 'pre-backup recovery marker survives the failed backup'
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert ($global:NovoraFixtureServices.NovoraPostgreSQL -eq 'Stopped') 'backup interruption restores an originally stopped PostgreSQL service'
  Assert ($global:NovoraFixtureServices.Novora -eq 'Stopped') 'backup interruption preserves an originally stopped Novora service'
  Assert (-not (Test-Path $statePath)) 'backup interruption recovery clears the marker'

  # A service transition is rejected before the marker or backup path is entered.
  $global:NovoraFixtureServices.Novora = 'StartPending'
  $global:NovoraFixtureBackupStarted = $false
  $transitionRejected = $false
  try { & "$scripts/prepare-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld } catch { $transitionRejected = $true }
  Assert $transitionRejected 'service transition state is rejected before protection starts'
  Assert (-not $global:NovoraFixtureBackupStarted) 'service transition rejection does not enter the backup path'
  Assert (-not (Test-Path $statePath)) 'service transition rejection does not create a recovery marker'
  $global:NovoraFixtureServices.Novora = 'Running'

  # A service can still be StartPending when recovery is retried. Waiting for
  # the existing transition avoids issuing a duplicate Start-Service request.
  $global:NovoraFixtureServices.Novora = 'StartPending'
  $pendingAttempt = [string](([IO.File]::ReadAllText((Join-Path $data 'config\windows-install-state.json')) | ConvertFrom-Json).attemptId)
  [IO.File]::WriteAllText($statePath, (@{ attemptId = $pendingAttempt; installRoot = [IO.Path]::GetFullPath($install); recoverySource = [IO.Path]::GetFullPath($scripts); snapshotReady = $false; oldFiles = @(); serviceWasRunning = $true; databaseWasRunning = $false; port = 3000 } | ConvertTo-Json -Depth 4))
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert ($global:NovoraFixtureServices.Novora -eq 'Running') 'recovery waits for a pending service start instead of restarting it'

  $global:NovoraFixtureServices.Novora = 'StartPending'
  $pendingState = @{ attemptId = $pendingAttempt; installRoot = [IO.Path]::GetFullPath($install); recoverySource = [IO.Path]::GetFullPath($scripts); snapshotReady = $false; oldFiles = @(); serviceWasRunning = $false; databaseWasRunning = $false; port = 3000 }
  [IO.File]::WriteAllText($statePath, ($pendingState | ConvertTo-Json -Depth 4))
  . "$scripts/operation-progress.ps1"
  Update-NovoraInstallJournal -DataRoot $data -Phase 'snapshot-ready' -AttemptId $pendingAttempt | Out-Null
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert ($global:NovoraFixtureServices.Novora -eq 'Stopped') 'recovery waits for a pending start before restoring the original stopped state'

  # Simulate a crash after the terminal journal write but before cleanup. A second
  # recovery invocation must only clean artifacts and remain safe to repeat.
  $snapshot = Join-Path $data 'install-recovery\files'
  $global:NovoraFixtureSnapshotPath = $snapshot
  New-Item -ItemType Directory -Force -Path $snapshot | Out-Null
  [IO.File]::WriteAllText((Join-Path $snapshot 'app.txt'), 'snapshot')
  $currentJournal = [IO.File]::ReadAllText((Join-Path $data 'config\windows-install-state.json')) | ConvertFrom-Json
  $terminalState = [ordered]@{ attemptId = [string]$currentJournal.attemptId; installRoot = [IO.Path]::GetFullPath($install); recoverySource = [IO.Path]::GetFullPath($scripts); snapshotReady = $true; oldFiles = @('app.txt'); serviceWasRunning = $true; databaseWasRunning = $false; port = 3000 }
  New-Item -ItemType Directory -Force -Path (Join-Path $data 'config') | Out-Null
  [IO.File]::WriteAllText($statePath, ($terminalState | ConvertTo-Json -Depth 4))
  . "$scripts/operation-progress.ps1"
  Update-NovoraInstallJournal -DataRoot $data -Phase 'completed' -AttemptId $terminalState.attemptId | Out-Null
  $global:NovoraFixtureSnapshotHandle = [IO.File]::Open((Join-Path $snapshot 'app.txt'), 'Open', 'Read', 'None')
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert ((Test-Path $statePath) -and (Test-Path $snapshot)) 'failed snapshot cleanup retains recovery marker and snapshot for retry'
  $global:NovoraFixtureSnapshotHandle.Dispose()
  $global:NovoraFixtureSnapshotHandle = $null
  & "$scripts/restore-install-services.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert (-not (Test-Path $statePath) -and -not (Test-Path $snapshot)) 'terminal recovery cleanup is idempotent after an interrupted cleanup'

  [IO.File]::WriteAllText($statePath, '{"attemptId":"blocked-maintenance"}')
  $maintenanceBlocked = $false
  try { Assert-NovoraInstallRecoveryReady $data } catch { $maintenanceBlocked = $true }
  Assert $maintenanceBlocked 'ordinary maintenance is blocked while a full-install recovery marker remains'
  Write-Output 'INSTALL RECOVERY RESILIENCE SMOKE PASS (isolated fixtures only)'
} finally {
  if ($global:NovoraFixtureSnapshotHandle) { $global:NovoraFixtureSnapshotHandle.Dispose() }
  Remove-Variable NovoraFixtureServices,NovoraFixtureBackupStarted,NovoraFixtureSnapshotHandle,NovoraFixtureSnapshotPath -Scope Global -ErrorAction SilentlyContinue
  Write-Output "Retained isolated fixtures: $root"
}
