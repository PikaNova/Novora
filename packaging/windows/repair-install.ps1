[CmdletBinding()]
param(
  [string]$InstallRoot = "$env:ProgramFiles\Novora",
  [string]$DataRoot = "$env:ProgramData\Novora",
  [string]$StagingRoot,
  [switch]$LockAlreadyHeld,
  [switch]$Rollback
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
. (Join-Path $PSScriptRoot 'install-recovery.ps1')
$maintenance = $null
$markerPath = Join-Path $DataRoot 'config\windows-install-repair.json'
$snapshotRoot = Join-Path $DataRoot 'install-recovery\repair-files'
$terminal = $false

function Get-RepairManifestEntries {
  param([string]$Root)
  $manifestPath = Join-Path $Root 'payload-files.json'
  if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw '修复 payload 缺少文件清单。' }
  $names = [string[]]([IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json)
  if ($names.Count -eq 0) { throw '修复 payload 文件清单为空。' }
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $entries = New-Object 'System.Collections.Generic.List[object]'
  foreach ($name in $names) {
    if (-not $seen.Add([string]$name)) { throw '修复 payload 文件清单包含重复路径。' }
    if ([string]$name -match '^(?i:postgres)[\\/]') { continue }
    $source = Resolve-NovoraPayloadFile $Root ([string]$name)
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "修复 payload 文件缺失：$name。" }
    $destination = Resolve-NovoraPayloadFile $InstallRoot ([string]$name)
    if (Test-Path -LiteralPath $destination -PathType Container) { throw "修复目标是目录：$name。" }
    $entries.Add([pscustomobject]@{ Name = [string]$name; Source = $source; Destination = $destination })
  }
  if ($entries.Count -eq 0) { throw '修复 payload 不包含可修复的程序文件。' }
  return $entries.ToArray()
}

function Write-RepairMarker {
  param([object[]]$Entries, [string]$AttemptId, [string]$ServicePathBefore)
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $markerPath), $snapshotRoot | Out-Null
  $value = [ordered]@{
    schemaVersion = 1
    attemptId = $AttemptId
    installRoot = [IO.Path]::GetFullPath($InstallRoot)
    stagingRoot = [IO.Path]::GetFullPath($StagingRoot)
    snapshotRoot = [IO.Path]::GetFullPath($snapshotRoot)
    files = @($Entries.Name)
    servicePathBefore = $ServicePathBefore
    databaseManaged = $false
    phase = 'snapshot-pending'
    snapshotReady = $false
    createdAt = (Get-Date).ToString('o')
  }
  Write-NovoraUtf8File -Path "$markerPath.tmp" -Content ($value | ConvertTo-Json -Depth 5)
  Move-Item -LiteralPath "$markerPath.tmp" -Destination $markerPath -Force
}

function Restore-RepairServiceRegistration {
  param([string]$ServicePathBefore)
  $registration = Get-CimInstance Win32_Service -Filter "Name='Novora'" -ErrorAction Stop
  if (-not $registration) {
    if ($ServicePathBefore) { throw 'Novora 服务注册在修复期间丢失，无法恢复原注册。' }
    return
  }
  if ($ServicePathBefore) {
    if ($registration.PathName -ne $ServicePathBefore) {
      $changed = Invoke-CimMethod -InputObject $registration -MethodName Change -Arguments @{ PathName = $ServicePathBefore }
      if ($changed.ReturnValue -ne 0) { throw "无法恢复 Novora 原服务路径（代码 $($changed.ReturnValue)）。" }
    }
  } else {
    $deleted = Invoke-NovoraNative "$env:SystemRoot\System32\sc.exe" @('delete', 'Novora')
    if ($deleted.ExitCode -notin @(0,1060)) { throw "无法移除本次修复新建的 Novora 服务（代码 $($deleted.ExitCode)）。" }
  }
}

function Set-RepairMarkerPhase([string]$Phase) {
  $value = [IO.File]::ReadAllText($markerPath) | ConvertFrom-Json
  $value.phase = $Phase
  if ($Phase -eq 'snapshot-ready') { $value.snapshotReady = $true }
  Write-NovoraUtf8File -Path "$markerPath.tmp" -Content ($value | ConvertTo-Json -Depth 5)
  Move-Item -LiteralPath "$markerPath.tmp" -Destination $markerPath -Force
}

function Save-RepairSnapshot {
  param([object[]]$Entries)
  foreach ($entry in $Entries) {
    if (-not (Test-Path -LiteralPath $entry.Destination -PathType Leaf)) { continue }
    $snapshot = Resolve-NovoraPayloadFile $snapshotRoot $entry.Name
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $snapshot) | Out-Null
    Copy-Item -LiteralPath $entry.Destination -Destination $snapshot -Force
  }
}

function Restore-RepairSnapshot {
  param([object[]]$Names)
  foreach ($name in $Names) {
    $snapshot = Resolve-NovoraPayloadFile $snapshotRoot ([string]$name)
    $destination = Resolve-NovoraPayloadFile $InstallRoot ([string]$name)
    if (Test-Path -LiteralPath $snapshot -PathType Leaf) {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
      Copy-Item -LiteralPath $snapshot -Destination $destination -Force
    } elseif (Test-Path -LiteralPath $destination -PathType Leaf) {
      Remove-Item -LiteralPath $destination -Force
    }
  }
}

function Copy-RepairFiles {
  param([object[]]$Entries, [string]$AttemptId)
  foreach ($entry in $Entries) {
    $destination = $entry.Destination
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
    $temporary = "$destination.novora-repair-$AttemptId.partial"
    $previous = "$destination.novora-repair-$AttemptId.previous"
    try {
      Copy-Item -LiteralPath $entry.Source -Destination $temporary -Force
      if (Test-Path -LiteralPath $destination -PathType Leaf) {
        [IO.File]::Replace($temporary, $destination, $previous, $true)
      } else {
        [IO.File]::Move($temporary, $destination)
      }
    } finally {
      if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $previous -PathType Leaf) { Remove-Item -LiteralPath $previous -Force -ErrorAction SilentlyContinue }
    }
  }
}

function Get-OwnedNovoraServiceRegistration {
  $registration = Get-CimInstance Win32_Service -Filter "Name='Novora'" -ErrorAction Stop
  if (-not $registration) { return $null }
  $match = [regex]::Match([string]$registration.PathName, '^\s*(?:"([^"]+)"|(\S+))')
  $executable = if ($match.Groups[1].Success) { $match.Groups[1].Value } else { $match.Groups[2].Value }
  $prefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
  if (-not $match.Success -or -not [IO.Path]::GetFullPath($executable).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Novora 服务名当前指向其它安装目录，修复已停止。'
  }
  return $registration
}

function Repair-NovoraServiceRegistration {
  $hostExe = Join-Path $InstallRoot 'NovoraServiceHost.exe'
  $nodeExe = Join-Path $InstallRoot 'runtime\node.exe'
  $envPath = Join-Path $DataRoot 'config\.env'
  $entrypoint = Join-Path $InstallRoot 'server-build\server\serve.js'
  foreach ($path in @($hostExe, $nodeExe, $envPath, $entrypoint)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "修复所需服务文件缺失：$path。" }
  }
  $binPath = '"{0}" --app-root "{1}" --node-path "{2}" --env-file "{3}" --entrypoint "{4}"' -f $hostExe, $InstallRoot, $nodeExe, $envPath, $entrypoint
  $registration = Get-OwnedNovoraServiceRegistration
  if ($registration) {
    if ($registration.PathName -ne $binPath) {
      $changed = Invoke-CimMethod -InputObject $registration -MethodName Change -Arguments @{ PathName = $binPath }
      if ($changed.ReturnValue -ne 0) { throw "无法修复 Novora 服务注册（代码 $($changed.ReturnValue)）。" }
    }
  } else {
    $credential = New-Object Management.Automation.PSCredential('NT AUTHORITY\LocalService', (New-Object Security.SecureString))
    New-Service -Name 'Novora' -BinaryPathName $binPath -DisplayName 'Novora School Server' -Description 'Novora school LAN server' -StartupType Manual -Credential $credential | Out-Null
  }
}

try {
  if (-not $LockAlreadyHeld) { $maintenance = Enter-NovoraMaintenance $InstallRoot $DataRoot }
  Assert-NovoraUpdateReady $InstallRoot
  $install = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
  if (-not $Rollback) {
    if (-not $StagingRoot) { throw '修复缺少暂存目录。' }
    $stage = [IO.Path]::GetFullPath($StagingRoot).TrimEnd('\')
    if (-not $stage.StartsWith(([IO.Path]::GetFullPath((Join-Path $install '.novora-staging')).TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw '修复暂存目录必须位于受控安装目录内。' }
  }
  if ($Rollback) {
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) { throw '没有可回退的修复记录。' }
    $marker = [IO.File]::ReadAllText($markerPath) | ConvertFrom-Json
    if (-not ([string]$marker.installRoot).Equals($install, [StringComparison]::OrdinalIgnoreCase)) { throw '修复记录与安装目录不匹配。' }
    if ($marker.phase -eq 'repair-completed') {
      try { if (Test-Path -LiteralPath $snapshotRoot) { Remove-Item -LiteralPath $snapshotRoot -Recurse -Force }; Remove-Item -LiteralPath $markerPath -Force } catch { }
      Write-NovoraProgress -Stage repair -Item '已完成修复的残留记录已清理' -Status succeeded -Current 1 -Total 1
      return
    }
    if ($marker.snapshotReady -eq $true) {
      Restore-RepairSnapshot ([string[]]$marker.files)
      Restore-RepairServiceRegistration ([string]$marker.servicePathBefore)
    }
    Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'repair-rolled-back' -AttemptId ([string]$marker.attemptId) -LastError '' | Out-Null
    Remove-Item -LiteralPath $markerPath -Force
    if (Test-Path -LiteralPath $snapshotRoot) { Remove-Item -LiteralPath $snapshotRoot -Recurse -Force }
    Write-NovoraProgress -Stage repair -Item '修复回退完成' -Status succeeded -Current 1 -Total 1
    $terminal = $true
    return
  }
  if (Test-Path -LiteralPath $markerPath -PathType Leaf) { throw '上次修复尚未完成，请先使用 -RepairOnly -Rollback 恢复。' }
  $entries = @(Get-RepairManifestEntries $stage)
  if (-not (Test-Path -LiteralPath (Join-Path $InstallRoot 'NovoraServiceHost.exe') -PathType Leaf)) { throw '缺少 Novora 服务宿主，无法修复服务注册。' }
  $existingService = Get-OwnedNovoraServiceRegistration
  $servicePathBefore = if ($existingService) { [string]$existingService.PathName } else { '' }
  $attemptId = [Guid]::NewGuid().ToString('N')
  Write-RepairMarker $entries $attemptId $servicePathBefore
  Save-RepairSnapshot $entries
  Set-RepairMarkerPhase 'snapshot-ready'
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'repairing' -AttemptId $attemptId -LastError '' | Out-Null
  Write-NovoraProgress -Stage repair -Item '恢复受管程序文件' -Current 0 -Total $entries.Count
  Set-RepairMarkerPhase 'repairing-files'
  Copy-RepairFiles $entries $attemptId
  Write-NovoraProgress -Stage repair -Item '修复 Novora 服务注册（不启动服务）' -Current $entries.Count -Total $entries.Count
  Repair-NovoraServiceRegistration
  Set-RepairMarkerPhase 'repair-completed'
  Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'repair-completed' -AttemptId $attemptId -LastError '' | Out-Null
  try {
    if (Test-Path -LiteralPath $snapshotRoot) { Remove-Item -LiteralPath $snapshotRoot -Recurse -Force }
    Remove-Item -LiteralPath $markerPath -Force
  } catch { Write-Warning '修复已完成，但回退快照或终态标记未清理；再次运行修复可安全清理。' }
  Write-NovoraProgress -Stage repair -Item '程序文件与服务注册修复完成' -Status succeeded -Current $entries.Count -Total $entries.Count
  $terminal = $true
} catch {
  if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
    $marker = $null
    try {
      $marker = [IO.File]::ReadAllText($markerPath) | ConvertFrom-Json
      if ($marker.snapshotReady -eq $true -and $marker.phase -ne 'repair-completed') {
        Restore-RepairSnapshot ([string[]]$marker.files)
        Restore-RepairServiceRegistration ([string]$marker.servicePathBefore)
      }
    } catch { }
    if ($marker -and $marker.phase -ne 'repair-completed') {
      try { Set-RepairMarkerPhase 'repair-failed' } catch { }
      try { Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'repair-failed' -AttemptId ([string]$marker.attemptId) -LastError $_.Exception.Message | Out-Null } catch { }
    }
  }
  Write-NovoraProgress -Stage repair -Item '修复失败，已保留修复记录' -Status failed -Message $_.Exception.Message
  throw
} finally {
  if ($maintenance) { $maintenance.ReleaseMutex(); $maintenance.Dispose() }
}
