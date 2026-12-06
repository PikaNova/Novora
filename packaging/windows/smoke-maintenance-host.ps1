[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$MaintenanceExe)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-maintenance-check-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
$runner = Join-Path $root 'fixture-runner.ps1'
$progress = @'
param([string]$InstallRoot, [string]$DataRoot, [switch]$Headless, [switch]$LockAlreadyHeld, [switch]$Silent)
function Write-FixtureProgress([string]$Stage, [string]$Item, [string]$Status = 'running', [int]$Current = 0, [int]$Total = 0) {
  $event = @{ stage = $Stage; item = $Item; status = $Status; current = $Current; total = $Total; elapsedSeconds = $Current; timeoutSeconds = 30; bytesCurrent = $Current * 1024; bytesTotal = $Total * 1024; filesCurrent = $Current; filesTotal = $Total; message = ''; healthAttempt = 0; healthRemainingSeconds = 0; lastResponse = '' } | ConvertTo-Json -Compress
  $tmp = "$env:NOVORA_PROGRESS_FILE.tmp"
  [IO.File]::WriteAllText($tmp, $event, (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $env:NOVORA_PROGRESS_FILE -Force
}
Write-FixtureProgress 'deploy' 'fixture deployment' running 0 3
Start-Sleep -Milliseconds 1200
Write-FixtureProgress 'deploy' 'fixture deployment' running 2 3
Start-Sleep -Milliseconds 1200
Write-FixtureProgress 'deploy' 'fixture deployment' succeeded 3 3
'@
[IO.File]::WriteAllText($runner, $progress, (New-Object Text.UTF8Encoding($true)))
try {
  & $MaintenanceExe --silent --runner $runner --install-root $root --data-root $root -- --TargetVersion 2.8.4
  if ($LASTEXITCODE -ne 0) { throw "Maintenance host did not propagate a successful runner exit code: $LASTEXITCODE" }
  Write-Output 'PASS: maintenance host consumes structured progress and propagates success'

  [IO.File]::WriteAllText($runner, $progress.Replace("Start-Sleep -Milliseconds 1200", 'Start-Sleep -Seconds 120'), (New-Object Text.UTF8Encoding($true)))
  & $MaintenanceExe --silent --timeout-seconds 60 --runner $runner --install-root $root --data-root $root -- --TargetVersion 2.8.4
  if ($LASTEXITCODE -eq 0) { throw 'Maintenance host did not fail a timed-out runner.' }
  Write-Output 'PASS: maintenance host terminates a timed-out runner with a nonzero exit code'
} finally {
  Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
