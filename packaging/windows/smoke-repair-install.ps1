#requires -Version 5.1
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-repair-install-' + [Guid]::NewGuid().ToString('N'))
$scripts = Join-Path $root 'scripts'
$install = Join-Path $root 'program'
$data = Join-Path $root 'data'
$stage = Join-Path $install '.novora-staging\2.8.4'
function Assert($Condition, $Description) { if (-not $Condition) { throw $Description }; Write-Output "PASS: $Description" }
New-Item -ItemType Directory -Force -Path $scripts, $install, (Join-Path $install 'runtime'), (Join-Path $install 'server-build\server'), (Join-Path $install 'postgres\bin'), $data, (Join-Path $data 'config'), (Join-Path $data 'logs'), (Join-Path $data 'backups'), (Join-Path $data 'postgres-data'), (Join-Path $stage 'server-build\server'), (Join-Path $stage 'postgres\bin') | Out-Null
Copy-Item "$PSScriptRoot\operation-progress.ps1", "$PSScriptRoot\install-recovery.ps1", "$PSScriptRoot\repair-install.ps1" $scripts
[IO.File]::WriteAllText((Join-Path $install 'NovoraServiceHost.exe'), 'host')
[IO.File]::WriteAllText((Join-Path $install 'runtime\node.exe'), 'node')
[IO.File]::WriteAllText((Join-Path $install 'server-build\server\serve.js'), 'old-entry')
[IO.File]::WriteAllText((Join-Path $install 'app.txt'), 'old-program')
[IO.File]::WriteAllText((Join-Path $stage 'app.txt'), 'repaired-program')
[IO.File]::WriteAllText((Join-Path $stage 'postgres\bin\postgres.exe'), 'repair-must-not-touch')
[IO.File]::WriteAllText((Join-Path $stage 'payload-files.json'), (@('app.txt','postgres/bin/postgres.exe') | ConvertTo-Json))
$sentinels = @{
  (Join-Path $data 'config\.env') = 'config-sentinel'
  (Join-Path $data 'logs\keep.log') = 'log-sentinel'
  (Join-Path $data 'backups\keep.dump') = 'backup-sentinel'
  (Join-Path $data 'postgres-data\PG_VERSION') = '16'
  (Join-Path $install 'postgres\bin\postgres.exe') = 'installed-postgres'
}
$global:RepairSmokePostgresServiceQueries = 0
foreach($entry in $sentinels.GetEnumerator()){ New-Item -ItemType Directory -Force -Path (Split-Path $entry.Key) | Out-Null; [IO.File]::WriteAllText($entry.Key,$entry.Value) }
[IO.File]::AppendAllText((Join-Path $scripts 'operation-progress.ps1'), @'
function Assert-NovoraUpdateReady { }
function Get-CimInstance { param($ClassName, $Filter, $ErrorAction) if ($Filter -like "*Name='NovoraPostgreSQL'*") { $global:RepairSmokePostgresServiceQueries++; return $null }; if ($Filter -like "*Name='Novora'*") { return [pscustomobject]@{ PathName = ('"' + (Join-Path $install 'NovoraServiceHost.exe') + '" --old-options'); Name = 'Novora' } }; return $null }
function Assert-NovoraServicePath { }
function Invoke-CimMethod { param($InputObject, $MethodName, $Arguments); return [pscustomobject]@{ ReturnValue = 0 } }
function Invoke-NovoraNative { param($FilePath, $Arguments); return @{ ExitCode = 0; Output = '' } }
function New-Service { param($Name, $BinaryPathName, $DisplayName, $Description, $StartupType, $Credential); return [pscustomobject]@{ Name = $Name } }
'@, (New-Object Text.UTF8Encoding($false)))
try {
  & "$scripts\repair-install.ps1" -InstallRoot $install -DataRoot $data -StagingRoot $stage -LockAlreadyHeld
  Assert ($LASTEXITCODE -eq 0 -or $null -eq $LASTEXITCODE) 'repair exits successfully in the isolated fixture'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'app.txt')) -eq 'repaired-program') 'managed program file is restored from the repair payload'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'postgres\bin\postgres.exe')) -eq 'installed-postgres') 'PostgreSQL program file is not touched by repair'
  foreach($entry in $sentinels.GetEnumerator()){ Assert ([IO.File]::ReadAllText($entry.Key) -eq $entry.Value) "repair preserves sentinel $($entry.Key)" }
  Assert (-not (Test-Path (Join-Path $data 'config\windows-install-repair.json'))) 'successful repair clears its marker'
  Assert ($global:RepairSmokePostgresServiceQueries -eq 0) 'repair never queries or changes PostgreSQL service registration'

  [IO.File]::WriteAllText((Join-Path $install 'app.txt'), 'old-again')
  [IO.File]::WriteAllText((Join-Path $stage 'app.txt'), 'repair-failure')
  Remove-Item -LiteralPath (Join-Path $data 'config\windows-install-state.json') -Force -ErrorAction SilentlyContinue
  [IO.File]::AppendAllText((Join-Path $scripts 'operation-progress.ps1'), "`r`nfunction Invoke-CimMethod { throw 'simulated service registration failure' }`r`n", (New-Object Text.UTF8Encoding($false)))
  $failed = $false
  try { & "$scripts\repair-install.ps1" -InstallRoot $install -DataRoot $data -StagingRoot $stage -LockAlreadyHeld } catch { $failed = $true }
  Assert $failed 'service registration failure returns a failed repair result'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'app.txt')) -eq 'old-again') 'failed repair restores the previous program file'
  Assert (Test-Path (Join-Path $data 'config\windows-install-repair.json')) 'failed repair retains a recovery marker'
  $repairJournal = [IO.File]::ReadAllText((Join-Path $data 'config\windows-install-state.json')) | ConvertFrom-Json
  Assert ($repairJournal.phase -eq 'repair-failed') 'failed repair leaves an identifiable nonterminal journal phase'
  foreach($entry in $sentinels.GetEnumerator()){ Assert ([IO.File]::ReadAllText($entry.Key) -eq $entry.Value) "failed repair preserves sentinel $($entry.Key)" }
  [IO.File]::AppendAllText((Join-Path $scripts 'operation-progress.ps1'), "`r`nfunction Invoke-CimMethod { return [pscustomobject]@{ ReturnValue = 0 } }`r`n", (New-Object Text.UTF8Encoding($false)))
  & "$scripts\repair-install.ps1" -InstallRoot $install -DataRoot $data -LockAlreadyHeld -Rollback
  Assert (-not (Test-Path (Join-Path $data 'config\windows-install-repair.json'))) 'explicit repair rollback clears its marker after restoring files and registration'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'app.txt')) -eq 'old-again') 'explicit repair rollback keeps the original program file'
  foreach($entry in $sentinels.GetEnumerator()){ Assert ([IO.File]::ReadAllText($entry.Key) -eq $entry.Value) "repair rollback preserves sentinel $($entry.Key)" }
  Write-Output 'REPAIR INSTALL SMOKE PASS (isolated files and mocked service APIs only)'
} finally { Write-Output "Retained isolated fixtures: $root" }
