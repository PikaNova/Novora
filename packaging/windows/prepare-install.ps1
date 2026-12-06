[CmdletBinding()]
param(
  [string]$InstallRoot = "$env:ProgramFiles\Novora",
  [string]$DataRoot = "$env:ProgramData\Novora",
  [string]$StagingRoot,
  [switch]$LockAlreadyHeld
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
. (Join-Path $PSScriptRoot 'install-recovery.ps1')
$maintenance = $null
try {
  if (-not $LockAlreadyHeld) { $maintenance = Enter-NovoraMaintenance $InstallRoot $DataRoot }
  $programPrefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
  $dataPrefix = [IO.Path]::GetFullPath($DataRoot).TrimEnd('\') + '\'
  if ($programPrefix.StartsWith($dataPrefix, [StringComparison]::OrdinalIgnoreCase) -or $dataPrefix.StartsWith($programPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw '程序目录与数据目录必须相互独立，未覆盖文件。' }
  Assert-NovoraUpdateReady $InstallRoot
  Assert-NovoraFullInstall $InstallRoot
  $statePath = Join-Path $DataRoot 'config\windows-install-recovery.json'
  if (Test-Path -LiteralPath $statePath) { throw '上次完整安装尚未完成，请先运行 restore-install-services.ps1 -Rollback 恢复，再重试。' }
  $journal = Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'preflight' -ProductVersion (Get-NovoraProductVersion $InstallRoot)
  Assert-NovoraServicePath Novora (Join-Path $InstallRoot 'NovoraServiceHost.exe')
  Assert-NovoraServicePath NovoraPostgreSQL (Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe') (Join-Path $DataRoot 'postgres-data')
  $service = Get-Service -Name Novora -ErrorAction SilentlyContinue
  $database = Get-Service -Name NovoraPostgreSQL -ErrorAction SilentlyContinue
  foreach ($entry in @(@{ Name = 'Novora'; Service = $service }, @{ Name = 'NovoraPostgreSQL'; Service = $database })) {
    if ($entry.Service -and $entry.Service.Status.ToString() -notin @('Running', 'Stopped')) {
      throw "$($entry.Name) 正在切换状态（$($entry.Service.Status)），请等待服务进入运行或停止状态后重试。"
    }
  }
  if ($service -and $service.Status -eq 'Running' -and $database -and $database.Status -ne 'Running') {
    throw 'Novora 正在运行但 PostgreSQL 未运行，当前服务状态不一致；请先检查服务再重试升级。'
  }
  $hasExistingCluster = Test-Path -LiteralPath (Join-Path $DataRoot 'postgres-data\PG_VERSION') -PathType Leaf
  $payloadIncludesPostgres = $true
  if ($StagingRoot -and (Test-Path -LiteralPath (Join-Path $StagingRoot 'payload-files.json') -PathType Leaf)) {
    $payloadNames = [string[]]([IO.File]::ReadAllText((Join-Path $StagingRoot 'payload-files.json')) | ConvertFrom-Json)
    $payloadIncludesPostgres = @($payloadNames | Where-Object { $_ -match '^(?i:postgres)[\\/]' }).Count -gt 0
  }
  $port = 3000
  $envPath = Join-Path $DataRoot 'config\.env'
  if (Test-Path -LiteralPath $envPath) {
    $match = [regex]::Match([IO.File]::ReadAllText($envPath), '(?m)^\s*PORT\s*=\s*["'']?(\d+)')
    if ($match.Success) { $port = [int]$match.Groups[1].Value }
  }
  $oldFiles = @(Get-NovoraPayloadFiles $InstallRoot)
  $snapshot = Join-Path $DataRoot 'install-recovery\files'
  if (Test-Path -LiteralPath $snapshot) { throw '存在未处理的安装快照，请检查 install-recovery 后再重试。' }
  $bytes = 0L
  foreach ($name in $oldFiles) { $bytes += (Get-Item -LiteralPath (Resolve-NovoraPayloadFile $InstallRoot $name)).Length }
  $drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($DataRoot)))
  if ($drive.AvailableFreeSpace -lt ($bytes + 256MB)) { throw '数据盘空间不足以保存程序回退快照，未覆盖文件。' }

  # Persist the pre-backup service state before pg_dump starts. If the process is
  # terminated while a stopped database is temporarily started for the backup,
  # recovery can still put both owned services back in their original states.
  $state = [ordered]@{
    attemptId = $journal.attemptId
    installRoot = [IO.Path]::GetFullPath($InstallRoot)
    recoverySource = [IO.Path]::GetFullPath($PSScriptRoot)
    recoveryPhase = if ($payloadIncludesPostgres -and $hasExistingCluster) { 'database-backup' } else { 'program-snapshot' }
    databaseProtected = $false
    backupInProgress = $payloadIncludesPostgres -and $hasExistingCluster
    databaseManaged = $payloadIncludesPostgres
    snapshotReady = $false
    oldFiles = $oldFiles
    serviceWasRunning = [bool]($service -and $service.Status -eq 'Running')
    databaseWasRunning = [bool]($database -and $database.Status -eq 'Running')
    port = $port
    createdAt = (Get-Date).ToString('o')
  }
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $statePath) | Out-Null
  Write-NovoraUtf8File -Path "$statePath.tmp" -Content ($state | ConvertTo-Json -Depth 4)
  Move-Item -LiteralPath "$statePath.tmp" -Destination $statePath -Force
  if ($payloadIncludesPostgres) {
    Invoke-NovoraPreInstallBackup -InstallRoot $InstallRoot -DataRoot $DataRoot
  }
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'database-protected' -AttemptId $journal.attemptId -DatabaseProtected ($payloadIncludesPostgres -and $hasExistingCluster) | Out-Null
  $state.recoveryPhase = 'database-protected'
  $state.databaseProtected = $payloadIncludesPostgres -and $hasExistingCluster
  $state.backupInProgress = $false
  Write-NovoraUtf8File -Path "$statePath.tmp" -Content ($state | ConvertTo-Json -Depth 4)
  Move-Item -LiteralPath "$statePath.tmp" -Destination $statePath -Force
  if ($payloadIncludesPostgres) { Assert-NovoraPostgresMajor -InstallRoot $InstallRoot -DataRoot $DataRoot }

  $state.recoveryPhase = 'program-snapshot'
  Write-NovoraUtf8File -Path "$statePath.tmp" -Content ($state | ConvertTo-Json -Depth 4)
  Move-Item -LiteralPath "$statePath.tmp" -Destination $statePath -Force

  # SCM can report Novora stopped while its child Node process is still closing.
  # PostgreSQL's normal service stop waits for those connections, so clear only
  # processes owned by this installation before stopping the database service.
  $existing = Get-Service -Name 'Novora' -ErrorAction SilentlyContinue
  if ($existing -and $existing.Status -ne 'Stopped') {
    Write-NovoraProgress -Stage upgrade -Item '停止 Novora'
    Request-NovoraService 'Novora' stop
    Wait-NovoraService 'Novora' 'Stopped' upgrade '等待 Novora 停止' 45
  }
  Write-NovoraProgress -Stage upgrade -Item '确认 Novora 受管进程已退出'
  Stop-NovoraOwnedProcessTrees -InstallRoot $InstallRoot | Out-Null
  if ($payloadIncludesPostgres) {
    $existing = Get-Service -Name 'NovoraPostgreSQL' -ErrorAction SilentlyContinue
    if ($existing -and $existing.Status -ne 'Stopped') {
      Write-NovoraProgress -Stage upgrade -Item '停止 NovoraPostgreSQL'
      Request-NovoraService 'NovoraPostgreSQL' stop
      Wait-NovoraService 'NovoraPostgreSQL' 'Stopped' upgrade '等待 NovoraPostgreSQL 停止' 45
    }
  }
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'services-stopped' -AttemptId $journal.attemptId -ServiceWasRunning $state.serviceWasRunning -DatabaseWasRunning $state.databaseWasRunning | Out-Null
  $prefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
  Get-Process -Name NovoraLauncher,NovoraTray -ErrorAction SilentlyContinue | Where-Object {
    $_.Path -and $_.Path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  } | Stop-Process -Force -ErrorAction Stop
  New-Item -ItemType Directory -Force -Path $snapshot | Out-Null
  Copy-NovoraPayloadFiles $InstallRoot $snapshot $oldFiles
  $state.snapshotReady = $true
  Write-NovoraUtf8File -Path "$statePath.tmp" -Content ($state | ConvertTo-Json -Depth 4)
  Move-Item -LiteralPath "$statePath.tmp" -Destination $statePath -Force
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'snapshot-ready' -AttemptId $journal.attemptId -ServiceWasRunning $state.serviceWasRunning -DatabaseWasRunning $state.databaseWasRunning -DatabaseProtected $hasExistingCluster -SnapshotReady $true | Out-Null
  Write-NovoraProgress -Stage upgrade -Item '服务已安全停止，数据库保护备份已保留' -Status succeeded -Current 1 -Total 1
} catch {
  try { Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'prepare-failed' -LastError $_.Exception.Message | Out-Null } catch { }
  throw
} finally {
  if ($maintenance) { $maintenance.ReleaseMutex(); $maintenance.Dispose() }
}
