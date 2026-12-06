[CmdletBinding()]
param(
  [string]$InstallRoot = "$env:ProgramFiles\Novora",
  [string]$DataRoot = "$env:ProgramData\Novora",
  [switch]$LockAlreadyHeld,
  [switch]$CurrentAttemptOnly,
  [switch]$Rollback
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
. (Join-Path $PSScriptRoot 'install-recovery.ps1')
$maintenance = $null
$transcribing = $false
$terminalWritten = $false

function Restore-NovoraOwnedServiceState {
  param([Parameter(Mandatory=$true)][string]$Name, [Parameter(Mandatory=$true)][bool]$ShouldRun, [Parameter(Mandatory=$true)][string]$Item)
  $service = Get-Service -Name $Name -ErrorAction SilentlyContinue
  if (-not $service) {
    if ($ShouldRun) { throw "$Name 服务已注册状态丢失，无法恢复原运行状态。" }
    return
  }
  $status = $service.Status.ToString()
  if ($status -notin @('Running', 'Stopped', 'StartPending', 'StopPending')) { throw "$Name 处于无法恢复的状态：$status。" }
  if ($ShouldRun) {
    if ($status -eq 'StopPending') { Wait-NovoraService $Name Stopped recovery ("等待 " + $Item + " 停止") 45; $status = 'Stopped' }
    if ($status -eq 'StartPending') { Wait-NovoraService $Name Running recovery ("等待 " + $Item + " 启动") 45; return }
    if ($status -ne 'Running') {
      Write-NovoraProgress -Stage recovery -Item ("恢复 " + $Item + " 原运行状态")
      Request-NovoraService $Name start
    }
    Wait-NovoraService $Name Running recovery ("等待 " + $Item + " 恢复运行") 45
  } else {
    if ($status -eq 'StopPending') { Wait-NovoraService $Name Stopped recovery ("等待 " + $Item + " 停止") 45; return }
    if ($status -eq 'StartPending') { Wait-NovoraService $Name Running recovery ("等待 " + $Item + " 启动") 45; $status = 'Running' }
    if ($status -ne 'Stopped') {
      Write-NovoraProgress -Stage recovery -Item ("恢复 " + $Item + " 原停止状态")
      Request-NovoraService $Name stop
      Wait-NovoraService $Name Stopped recovery ("等待 " + $Item + " 恢复停止") 45
    }
  }
}

function Remove-NovoraRecoveryArtifacts {
  param([Parameter(Mandatory=$true)][string]$StatePath, [Parameter(Mandatory=$true)][string]$Snapshot)
  # Remove the snapshot first and the marker second. If the process is interrupted
  # between these operations, a terminal journal lets the next invocation retry.
  if (Test-Path -LiteralPath $Snapshot) { Remove-Item -LiteralPath $Snapshot -Recurse -Force }
  if (Test-Path -LiteralPath $StatePath) { Remove-Item -LiteralPath $StatePath -Force }
}

try {
  if (-not $LockAlreadyHeld) { $maintenance = Enter-NovoraMaintenance $InstallRoot $DataRoot -AllowInstallRecovery }
  $statePath = Join-Path $DataRoot 'config\windows-install-recovery.json'
  if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) { return }
  New-Item -ItemType Directory -Force -Path (Join-Path $DataRoot 'logs') | Out-Null
  Start-Transcript -Path (Join-Path $DataRoot 'logs\install-recovery.log') -Append | Out-Null
  $transcribing = $true
  $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
  $journalPath = Join-Path $DataRoot 'config\windows-install-state.json'
  $journal = if (Test-Path -LiteralPath $journalPath -PathType Leaf) { [IO.File]::ReadAllText($journalPath) | ConvertFrom-Json } else { $null }
  if ($journal -and $journal.attemptId -and $state.attemptId -and $journal.attemptId -ne $state.attemptId) { throw '安装恢复记录与 journal 尝试编号不一致。' }
  # A failed preflight must never roll back a recovery record from an earlier setup.
  if ($CurrentAttemptOnly -and [string]$state.recoverySource -ne [IO.Path]::GetFullPath($PSScriptRoot)) { return }
  if (-not ([string]$state.installRoot).Equals([IO.Path]::GetFullPath($InstallRoot), [StringComparison]::OrdinalIgnoreCase)) { throw '安装恢复记录与安装目录不匹配。' }
  $snapshot = Join-Path $DataRoot 'install-recovery\files'
  if ($journal -and $journal.attemptId -eq $state.attemptId -and $journal.phase -in @('completed', 'rolled-back')) {
    try { Remove-NovoraRecoveryArtifacts -StatePath $statePath -Snapshot $snapshot }
    catch { Write-Warning '安装已完成，但恢复标记或旧程序快照未清理，请重试恢复清理。' }
    return
  }
  Assert-NovoraServicePath Novora (Join-Path $InstallRoot 'NovoraServiceHost.exe')
  Assert-NovoraServicePath NovoraPostgreSQL (Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe') (Join-Path $DataRoot 'postgres-data')
  if ($Rollback -and $state.snapshotReady) {
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'rolling-back' -AttemptId $state.attemptId -LastError '开始恢复旧程序和服务' | Out-Null
    $servicesToStop = @('Novora')
    if ($null -eq $state.databaseManaged -or $state.databaseManaged -eq $true) { $servicesToStop += 'NovoraPostgreSQL' }
    foreach ($name in $servicesToStop) {
      $service = Get-Service -Name $name -ErrorAction SilentlyContinue
      if ($service) {
        $status = $service.Status.ToString()
        if ($status -eq 'StartPending') { Wait-NovoraService $name Running recovery ("等待 " + $name + " 启动") 45; $status = 'Running' }
        if ($status -eq 'StopPending') { Wait-NovoraService $name Stopped recovery ("等待 " + $name + " 停止") 45; $status = 'Stopped' }
      }
      if ($service -and $status -ne 'Stopped') {
        Request-NovoraService $name stop
        Wait-NovoraService $name Stopped recovery ("停止 " + $name) 45
      }
    }
    # Remove only files shipped by this installer. Unknown user files are retained.
    $manifest = Join-Path $PSScriptRoot 'payload-files.json'
    if (Test-Path -LiteralPath $manifest) {
      foreach ($name in ([IO.File]::ReadAllText($manifest) | ConvertFrom-Json)) {
        $path = Resolve-NovoraPayloadFile $InstallRoot $name
        if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
      }
    }
    Copy-NovoraPayloadFiles $snapshot $InstallRoot @($state.oldFiles)
    Get-ChildItem -LiteralPath $InstallRoot -File -Recurse -Force | Where-Object {
      $_.Name -match '\.novora-[0-9a-f]{32}\.(partial|previous)$'
    } | Remove-Item -Force
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'rollback-files-restored' -AttemptId $state.attemptId -LastError '' | Out-Null
  } elseif ($Rollback) {
    # A backup can be interrupted before the program snapshot exists. Mark the
    # recovery operation before correcting service state, but never touch files.
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'rollback-files-restored' -AttemptId $state.attemptId -LastError '恢复备份中断前的服务状态' | Out-Null
  } elseif (-not $Rollback) {
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'committing' -AttemptId $state.attemptId | Out-Null
    if (-not $state.snapshotReady) { throw '安装快照尚未完成，不能提交覆盖安装。' }
    # Root payload is now the active application. Old version directories remain recoverable.
    $pointer = Join-Path $InstallRoot 'active-version.json'
    if (Test-Path -LiteralPath $pointer) { Remove-Item -LiteralPath $pointer -Force }
    $manifestPath = Join-Path $InstallRoot 'payload-files.json'
    $oldManifest = Join-Path $snapshot 'payload-files.json'
    if ((Test-Path -LiteralPath $manifestPath) -and (Test-Path -LiteralPath $oldManifest)) {
      $current = [string[]]([IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json)
      foreach ($name in ([IO.File]::ReadAllText($oldManifest) | ConvertFrom-Json)) {
        if ($name -notin $current) {
          $path = Resolve-NovoraPayloadFile $InstallRoot $name
          if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path -Force }
        }
      }
    }
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'commit-files-ready' -AttemptId $state.attemptId -LastError '' | Out-Null
  }
  $databaseWasRunning = $state.databaseWasRunning -eq $true
  $databaseManaged = if ($null -ne $state.databaseManaged) { $state.databaseManaged -eq $true } else { $true }
  $serviceWasRunning = $state.serviceWasRunning -eq $true
  # A rollback must start the old executable, while a normal commit starts the
  # newly deployed one. In both cases the database state is restored explicitly,
  # including the stopped state that was previously lost after backup interruption.
  if ($Rollback) { $script:NovoraPostgresVersion = '' }
  if ($Rollback -or $state.snapshotReady -or $state.recoveryPhase -eq 'database-backup') {
    if ($databaseManaged) { Assert-NovoraPostgresMajor -InstallRoot $InstallRoot -DataRoot $DataRoot }
    Assert-NovoraServicePath Novora (Join-Path $InstallRoot 'NovoraServiceHost.exe')
    if ($databaseManaged) { Assert-NovoraServicePath NovoraPostgreSQL (Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe') (Join-Path $DataRoot 'postgres-data') }
    if ($databaseManaged -and $databaseWasRunning) {
      Restore-NovoraOwnedServiceState -Name 'NovoraPostgreSQL' -ShouldRun $true -Item 'PostgreSQL'
      Restore-NovoraOwnedServiceState -Name 'Novora' -ShouldRun $serviceWasRunning -Item 'Novora'
    } elseif ($databaseManaged) {
      Restore-NovoraOwnedServiceState -Name 'Novora' -ShouldRun $serviceWasRunning -Item 'Novora'
      Restore-NovoraOwnedServiceState -Name 'NovoraPostgreSQL' -ShouldRun $false -Item 'PostgreSQL'
    } else {
      Restore-NovoraOwnedServiceState -Name 'Novora' -ShouldRun $serviceWasRunning -Item 'Novora'
    }
    if ($serviceWasRunning) { Wait-NovoraHealth -Port ([int]$state.port) -TimeoutSeconds 90 }
  }
  $terminalPhase = if ($Rollback) { 'rolled-back' } else { 'completed' }
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase $terminalPhase -AttemptId $state.attemptId -LastError '' | Out-Null
  $terminalWritten = $true
  try { Remove-NovoraRecoveryArtifacts -StatePath $statePath -Snapshot $snapshot }
  catch { Write-Warning '安装已完成，但恢复标记或旧程序快照未清理，请重试恢复清理。' }
  Write-NovoraProgress -Stage recovery -Item '原有服务运行状态已恢复' -Status succeeded -Current 1 -Total 1
} catch {
  if (-not $terminalWritten) {
    try { Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'recovery-failed' -AttemptId $state.attemptId -LastError $_.Exception.Message | Out-Null } catch { }
  }
  throw
} finally {
  if ($transcribing) { Stop-Transcript | Out-Null }
  if ($maintenance) { $maintenance.ReleaseMutex(); $maintenance.Dispose() }
}
