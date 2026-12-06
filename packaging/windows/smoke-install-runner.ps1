# Run with Windows PowerShell 5.1. Every payload file and executable is synthetic.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-runner-check-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$className = 'Prerequisite' + [Guid]::NewGuid().ToString('N')
$source = '[assembly: System.Reflection.AssemblyFileVersion("14.44.35211.0")] public class ' + $className + ' { public static int Main(string[] args) { string root = System.AppDomain.CurrentDomain.BaseDirectory; if (args.Length > 0 && args[0] == "runtime-child") { System.Threading.Thread.Sleep(10000); return 0; } if (System.IO.File.Exists(System.IO.Path.Combine(root, "runtime-delay.txt"))) { System.Diagnostics.Process.Start(System.Reflection.Assembly.GetExecutingAssembly().Location, "runtime-child"); System.Threading.Thread.Sleep(10000); } System.IO.File.WriteAllText(System.IO.Path.Combine(root, "runtime.marker"), "synthetic"); return int.Parse(System.IO.File.ReadAllText(System.IO.Path.Combine(root, "runtime-exit.txt"))); } }'
Add-Type -TypeDefinition $source -OutputType ConsoleApplication -OutputAssembly (Join-Path $root 'vc_redist.x64.exe')
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'operation-progress.ps1') -Destination $root
# Replay the build-time stamp: the runner's pre-install guard compares the installation on
# disk against the installer's own product version, which only exists once it is injected.
# The BOM stays because Windows PowerShell 5.1 cannot decode this helper's Chinese labels
# from a BOM-less script.
$helperPath = Join-Path $root 'operation-progress.ps1'
$versionMarker = "(NovoraProductVersion = ')[^']*(')"
$helperText = [IO.File]::ReadAllText($helperPath)
if ([regex]::Matches($helperText, $versionMarker).Count -ne 1) { throw 'operation-progress.ps1 must hold exactly one injectable version marker.' }
[IO.File]::WriteAllText($helperPath, [regex]::Replace($helperText, $versionMarker, '${1}2.8.1${2}'), (New-Object Text.UTF8Encoding($true)))
# Inject registry values only into a disposable copy. Version comparison,
# process execution and worker failure propagation still run production code.
$runner = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'install-runner.ps1'))
$start = $runner.IndexOf('foreach ($view in @([Microsoft.Win32.RegistryView]')
$end = $runner.IndexOf('if ($bundledVersion -and $installedVersion', $start)
if ($start -lt 0 -or $end -lt $start) { throw 'Runtime registry fixture seam does not match production.' }
$mock = '$installedVersion = if (Test-Path (Join-Path (Split-Path $runtime) "installed-version.txt")) { [version]([IO.File]::ReadAllText((Join-Path (Split-Path $runtime) "installed-version.txt"))) } else { $null };' + "`r`n"
$runner = $runner.Substring(0, $start) + $mock + $runner.Substring($end)
# Keep nested deadlines separate: the prerequisite timeout must be allowed to fire
# before the outer runner timeout, otherwise the test races two independent killers.
$runner = $runner.Replace('$runtimeWatch.Elapsed.TotalSeconds -ge 300', '$runtimeWatch.Elapsed.TotalSeconds -ge 2')
$runner = $runner.Replace('$script:stepTimeoutSeconds = if ($PrepareOnly -or $DeployStagedOnly -or $ClearStagingOnly -or $QuarantineStagingOnly -or $CleanupOnly) { 2700 } else { 1500 }', '$script:stepTimeoutSeconds = if (Test-Path (Join-Path $InstallRoot ''force-timeout.txt'')) { 8 } elseif ($PrepareOnly -or $DeployStagedOnly -or $ClearStagingOnly -or $QuarantineStagingOnly -or $CleanupOnly) { 2700 } else { 1500 }')
if ($runner -notmatch '\$runtimeWatch\.Elapsed\.TotalSeconds -ge 2' -or -not $runner.Contains("force-timeout.txt')) { 8 }")) {
  throw 'Timeout fixture did not separate the inner prerequisite and outer runner deadlines.'
}
[IO.File]::WriteAllText((Join-Path $root 'install-runner.ps1'), $runner, (New-Object Text.UTF8Encoding($true)))
@'
param($InstallRoot, $DesktopPath)
[IO.File]::WriteAllText((Join-Path $InstallRoot 'shortcut.marker'), 'created')
'@ | Set-Content -LiteralPath (Join-Path $root 'shortcuts.ps1') -Encoding UTF8
@'
param($InstallRoot, $DataRoot, [switch]$LockAlreadyHeld, [switch]$CurrentAttemptOnly, [switch]$Rollback)
if (-not $LockAlreadyHeld) { exit 31 }
if (Test-Path -LiteralPath (Join-Path $DataRoot 'fail-recovery.txt')) { throw 'synthetic recovery failure' }
if ($Rollback) { $value = 'rollback' } else { $value = 'commit' }
[IO.File]::WriteAllText((Join-Path $InstallRoot 'recovery.marker'), ($value + '|' + $DataRoot))
if ($Rollback -and (Test-Path -LiteralPath (Join-Path $DataRoot 'remove-recovery.txt'))) { Remove-Item -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -Force -ErrorAction SilentlyContinue }
Write-NovoraProgress -Stage recovery -Item 'fixture recovery heartbeat'
'@ | Set-Content -LiteralPath (Join-Path $root 'restore-install-services.ps1') -Encoding UTF8
@'
function Assert-NovoraUpdateReady { }
function Assert-NovoraFullInstall { }
'@ | Add-Content -LiteralPath $helperPath -Encoding UTF8
@'
param($InstallRoot, $DataRoot, $StagingRoot, [switch]$LockAlreadyHeld)
$config = Join-Path $DataRoot 'config'
New-Item -ItemType Directory -Force -Path $config | Out-Null
[IO.File]::WriteAllText((Join-Path $config 'windows-install-recovery.json'), '{"attemptId":"fixture"}')
[IO.File]::WriteAllText((Join-Path $InstallRoot 'prepare.marker'), 'entered')
'@ | Set-Content -LiteralPath (Join-Path $root 'prepare-install.ps1') -Encoding UTF8
@'
param($InstallRoot, $StagingRoot, $DataRoot)
[IO.File]::WriteAllText((Join-Path $InstallRoot 'deploy.marker'), 'entered')
if (Test-Path -LiteralPath (Join-Path $DataRoot 'fail-deploy.txt')) { throw 'synthetic staged deployment failure' }
'@ | Set-Content -LiteralPath (Join-Path $root 'deploy-staged-payload.ps1') -Encoding UTF8
function Run-Fixture([string]$Ending, [bool]$ShouldSucceed, [string]$InstalledVersion = '', [int]$RuntimeExit = 0, [switch]$RuntimeDelay, [switch]$StepDelay) {
  $script = @'
param($InstallRoot, $DataRoot, [switch]$NoTray, [switch]$NoInitialize, [switch]$NoShortcuts, [switch]$Quiet, [switch]$LockAlreadyHeld)
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
[IO.File]::WriteAllText((Join-Path $InstallRoot 'service.marker'), 'entered')
Write-NovoraProgress -Stage database -Item 'fixture database stage'
'@
  foreach ($name in @('service.marker','shortcut.marker','runtime.marker','installed-version.txt','late-worker.marker')) { [IO.File]::Delete((Join-Path $root $name)) }
  if ($InstalledVersion) { [IO.File]::WriteAllText((Join-Path $root 'installed-version.txt'), $InstalledVersion) }
  [IO.File]::WriteAllText((Join-Path $root 'runtime-exit.txt'), "$RuntimeExit")
  if ($RuntimeDelay) { [IO.File]::WriteAllText((Join-Path $root 'runtime-delay.txt'), '1') } else { [IO.File]::Delete((Join-Path $root 'runtime-delay.txt')) }
  if ($StepDelay) { [IO.File]::WriteAllText((Join-Path $root 'force-timeout.txt'), '1'); $Ending = @'
$childStart = New-Object Diagnostics.ProcessStartInfo
$childStart.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$childStart.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $InstallRoot 'late-worker.ps1') + '"'
$childStart.UseShellExecute = $false
[Diagnostics.Process]::Start($childStart).Dispose()
Start-Sleep -Seconds 20
'@ } else { [IO.File]::Delete((Join-Path $root 'force-timeout.txt')) }
  ($script + "`r`n" + $Ending) | Set-Content -LiteralPath (Join-Path $root 'install.ps1') -Encoding UTF8
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') -InstallRoot $root -DataRoot $root -Silent
  $code = $LASTEXITCODE
  $runtimeExpected = -not $InstalledVersion -or [version]$InstalledVersion -lt [version]'14.44.35211.0'
  $serviceExpected = -not $runtimeExpected -or ($RuntimeExit -in @(0,1638,3010) -and -not $RuntimeDelay)
  if ((Test-Path -LiteralPath (Join-Path $root 'service.marker')) -ne $serviceExpected) { throw "Runtime failure did not prevent service setup (runtimeDelay=$RuntimeDelay, stepDelay=$StepDelay, forceTimeout=$(Test-Path (Join-Path $root 'force-timeout.txt')), ending=$Ending)." }
  if ((Test-Path -LiteralPath (Join-Path $root 'runtime.marker')) -ne ($runtimeExpected -and -not $RuntimeDelay)) { throw 'Runtime skip/install mismatch.' }
  if (($code -eq 0) -ne $ShouldSucceed -or (Test-Path -LiteralPath (Join-Path $root 'shortcut.marker')) -ne $ShouldSucceed) {
    throw "Runner failure propagation mismatch: ending=$Ending, exit=$code"
  }
  Write-Output "PASS: runner $Ending (exit $code), installed=$InstalledVersion, runtimeExit=$RuntimeExit, runtimeExecuted=$runtimeExpected, subsequent shortcuts=$ShouldSucceed"
}
try {
  Run-Fixture 'exit 7' $false
  Run-Fixture "throw 'fixture denied'" $false
  Run-Fixture 'exit 0' $true '14.51.36247.0'
  Run-Fixture 'exit 0' $true
  Run-Fixture 'exit 0' $false '' 1603
  Run-Fixture 'exit 0' $true '14.40.33810.0' 1638
  Run-Fixture 'exit 0' $true '' 3010
  $customDataRoot = Join-Path $root 'custom-data'
  $recoveryMarker = Join-Path $customDataRoot 'config\windows-install-recovery.json'
  New-Item -ItemType Directory -Force -Path (Split-Path $recoveryMarker) | Out-Null
  [IO.File]::WriteAllText($recoveryMarker, '{"phase":"restore-required"}')
  [IO.File]::WriteAllText((Join-Path $root 'installed-version.txt'), '14.51.36247.0')
  [IO.File]::Delete((Join-Path $root 'service.marker'))
  [IO.File]::Delete((Join-Path $root 'shortcut.marker'))
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') -InstallRoot $root -DataRoot $customDataRoot -Silent
  $recoveryBlockedExit = $LASTEXITCODE
  if ($recoveryBlockedExit -eq 0) { throw 'Runner ignored an unfinished recovery marker under the custom DataRoot.' }
  if ((Test-Path -LiteralPath (Join-Path $root 'service.marker')) -or (Test-Path -LiteralPath (Join-Path $root 'shortcut.marker'))) { throw 'Runner started installation steps despite the custom DataRoot recovery marker.' }
  if (-not (Test-Path -LiteralPath $recoveryMarker)) { throw 'Runner changed the custom DataRoot recovery marker.' }
  Write-Output 'PASS: runner blocks before starting steps when recovery is required under a custom DataRoot'
  Remove-Item -LiteralPath $recoveryMarker -Force
  $fullInstallData = Join-Path $root 'full-install-data'
  $fullInstallMarker = Join-Path $fullInstallData 'config\windows-install-recovery.json'
  $fullInstallStage = Join-Path $root '.novora-staging\2.8.1'
  New-Item -ItemType Directory -Force -Path $fullInstallStage, $fullInstallData | Out-Null
  [IO.File]::WriteAllText((Join-Path $fullInstallData 'fail-deploy.txt'), '1')
  [IO.File]::WriteAllText((Join-Path $fullInstallData 'remove-recovery.txt'), '1')
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') -InstallRoot $root -DataRoot $fullInstallData -TargetVersion '2.8.1' -StagingRoot $fullInstallStage -FullInstall -LockAlreadyHeld -Silent
  $fullInstallExit = $LASTEXITCODE
  if ($fullInstallExit -eq 0 -or -not (Test-Path -LiteralPath (Join-Path $root 'prepare.marker'))) { throw "Synthetic full install did not fail after preparation (exit=$fullInstallExit, prepare=$(Test-Path (Join-Path $root 'prepare.marker')))." }
  if (Test-Path -LiteralPath $fullInstallMarker) { throw 'Full-install rollback did not clear its current-attempt recovery marker.' }
  if (-not (Test-Path -LiteralPath (Join-Path $root 'recovery.marker')) -or [IO.File]::ReadAllText((Join-Path $root 'recovery.marker')) -ne ('rollback|' + $fullInstallData)) { throw 'Full-install rollback was blocked by its own recovery marker.' }
  Write-Output 'PASS: full-install deployment failure rolls back through its current-attempt recovery marker'
  $stagingParent = Join-Path $root '.novora-staging'
  $stagingRoot = Join-Path $stagingParent '2.8.1'
  $userSentinel = Join-Path $root 'user-data\keep.txt'
  New-Item -ItemType Directory -Force -Path (Join-Path $stagingRoot 'server-build\nested'), (Split-Path $userSentinel) | Out-Null
  [IO.File]::WriteAllText((Join-Path $stagingRoot 'package.json'), '{}')
  [IO.File]::WriteAllText((Join-Path $stagingRoot 'server-build\nested\payload.js'), 'synthetic')
  [IO.File]::WriteAllText($userSentinel, 'must survive')
  $otherVersionCleanup = Join-Path $stagingParent ('.cleanup-2.8.2-' + ([Guid]::NewGuid().ToString('N')))
  $currentVersionCleanup = Join-Path $stagingParent ('.cleanup-2.8.1-' + ([Guid]::NewGuid().ToString('N')))
  $invalidCleanup = Join-Path $stagingParent '.cleanup-invalid'
  New-Item -ItemType Directory -Force -Path $otherVersionCleanup, $currentVersionCleanup, $invalidCleanup | Out-Null
  [IO.File]::WriteAllText((Join-Path $currentVersionCleanup 'old.txt'), 'old')
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') -InstallRoot $root -DataRoot $root -TargetVersion '2.8.1' -StagingRoot $stagingRoot -QuarantineStagingOnly -LockAlreadyHeld -Silent
  if ($LASTEXITCODE -ne 0 -or (Test-Path -LiteralPath $stagingRoot)) { throw 'Runner did not isolate the same-version staging tree.' }
  for ($attempt = 0; $attempt -lt 40 -and (Test-Path -LiteralPath $currentVersionCleanup); $attempt++) { Start-Sleep -Milliseconds 250 }
  $quarantined = @(Get-ChildItem -LiteralPath $stagingParent -Directory -Force | Where-Object { $_.Name -match '^\.cleanup-2\.8\.1-[0-9a-f]{32}$' })
  if ($quarantined.Count -ne 0) { throw 'Runner left a current-version cleanup directory after scheduling background cleanup.' }
  if (-not (Test-Path -LiteralPath $userSentinel) -or -not (Test-Path -LiteralPath $otherVersionCleanup) -or -not (Test-Path -LiteralPath $invalidCleanup)) { throw 'Staging cleanup escaped its controlled version directory.' }
  Write-Output 'PASS: runner isolates same-version staging, protects user data, and filters cleanup residue by version'

  $blockedTarget = Join-Path $stagingParent '2.8.1'
  $lockedFile = Join-Path $blockedTarget 'locked.txt'
  New-Item -ItemType Directory -Force -Path $blockedTarget | Out-Null
  [IO.File]::WriteAllText($lockedFile, 'locked')
  $fileLock = [IO.File]::Open($lockedFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') -InstallRoot $root -DataRoot $root -TargetVersion '2.8.1' -StagingRoot $blockedTarget -QuarantineStagingOnly -LockAlreadyHeld -Silent
    $renameFailureExit = $LASTEXITCODE
  } finally { $fileLock.Dispose() }
  if ($renameFailureExit -eq 0 -or -not (Test-Path -LiteralPath $blockedTarget -PathType Container) -or -not (Test-Path -LiteralPath $lockedFile -PathType Leaf)) { throw 'Runner did not preserve the original staging directory after a rename failure.' }
  Remove-Item -LiteralPath $blockedTarget -Recurse -Force
  Write-Output 'PASS: runner preserves the original staging directory when a child file blocks the rename'
  foreach ($rollback in @($false, $true)) {
    [IO.File]::Delete((Join-Path $root 'recovery.marker'))
    $recoveryArguments = @('-InstallRoot', $root, '-DataRoot', $customDataRoot, '-RecoveryOnly', '-LockAlreadyHeld', '-Silent')
    if ($rollback) { $recoveryArguments += '-Rollback' }
    & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') @recoveryArguments
    $expectedRecovery = if ($rollback) { 'rollback|' } else { 'commit|' }
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath (Join-Path $root 'recovery.marker')) -or [IO.File]::ReadAllText((Join-Path $root 'recovery.marker')) -ne ($expectedRecovery + $customDataRoot)) { throw "Runner recovery mode failed (rollback=$rollback, exit=$LASTEXITCODE)." }
    Write-Output "PASS: runner recovery-only mode propagates DataRoot and rollback=$rollback"
  }
  [IO.File]::WriteAllText((Join-Path $customDataRoot 'fail-recovery.txt'), '1')
  $recoveryFailureArguments = @('-InstallRoot', $root, '-DataRoot', $customDataRoot, '-RecoveryOnly', '-LockAlreadyHeld', '-Silent')
  & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install-runner.ps1') @recoveryFailureArguments
  if ($LASTEXITCODE -eq 0) { throw 'Runner reported success after the isolated recovery script failed.' }
  Remove-Item -LiteralPath (Join-Path $customDataRoot 'fail-recovery.txt') -Force
  Write-Output 'PASS: runner recovery-only mode propagates a failed recovery exit code'
  Run-Fixture 'exit 0' $false '' 0 -RuntimeDelay
  Start-Sleep -Milliseconds 750
  $lateRuntimeMarkers = @('runtime.marker', 'service.marker') | Where-Object { Test-Path -LiteralPath (Join-Path $root $_) }
  if ($lateRuntimeMarkers.Count -ne 0) { throw "Timed-out runtime left late markers: $($lateRuntimeMarkers -join ', ')" }
  $timeoutState = Join-Path $root 'config\windows-install-state.json'
  $runtimeTimeoutJournal = if (Test-Path -LiteralPath $timeoutState) { [IO.File]::ReadAllText($timeoutState) | ConvertFrom-Json } else { $null }
  if ($runtimeTimeoutJournal -and $runtimeTimeoutJournal.phase -eq 'step-timeout') { throw 'runtime prerequisite timeout was misreported as an outer runner timeout' }
  $owned = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq (Join-Path $root 'vc_redist.x64.exe') })
  if ($owned.Count -ne 0) { throw 'runtime timeout left the synthetic runtime process tree running' }
  Remove-Item -LiteralPath $timeoutState -Force
  $lateWorker = Join-Path $root 'late-worker.ps1'
  [IO.File]::WriteAllText($lateWorker, "Start-Sleep -Seconds 12`r`n[IO.File]::WriteAllText((Join-Path `$PSScriptRoot 'late-worker.marker'), 'late')", (New-Object Text.UTF8Encoding($true)))
  Run-Fixture 'exit 0' $false -StepDelay
  if (-not (Test-Path -LiteralPath (Join-Path $root 'service.marker'))) { throw 'Outer-timeout fixture did not reach its body before the timeout.' }
  if (-not (Test-Path -LiteralPath $timeoutState)) { throw 'runner step timeout did not create an install journal' }
  $timeoutJournal = [IO.File]::ReadAllText($timeoutState) | ConvertFrom-Json
  if ($timeoutJournal.phase -ne 'step-timeout' -or $timeoutJournal.lastError -notmatch '超过') { throw 'runner step timeout journal did not preserve the timeout reason' }
  # Wait past the worker's scheduled write. A marker appearing here proves the
  # timeout only returned while the child process was still alive.
  Start-Sleep -Milliseconds 6500
  if (Test-Path -LiteralPath (Join-Path $root 'late-worker.marker')) { throw 'Outer-timeout process tree left a late marker.' }
  $lateWorkers = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine -like "*late-worker.ps1*" })
  if ($lateWorkers.Count -ne 0) { throw "Outer-timeout process tree left $($lateWorkers.Count) late-worker process(es): $($lateWorkers.ProcessId -join ', ')" }
  # The runtime step appended to a real log through Write-RuntimeStatus: Windows PowerShell 5.1
  # would have created it with a BOM via Add-Content -Encoding UTF8.
  $runtimeLog = Join-Path $root 'logs\runtime-check.log'
  $runtimeBytes = [IO.File]::ReadAllBytes($runtimeLog)
  if ($runtimeBytes[0] -eq 0xEF) { throw 'Runtime status log was created with a BOM.' }
  if ((Get-Content -LiteralPath $runtimeLog).Count -lt 1) { throw 'Runtime status log is empty.' }
  Write-Output "PASS: runtime status log is BOM-free UTF-8 ($((Get-Content -LiteralPath $runtimeLog).Count) lines)"
  Write-Output 'INSTALL RUNNER SMOKE PASS (synthetic payload only)'
} finally { Write-Output "Retained fixtures: $root" }
