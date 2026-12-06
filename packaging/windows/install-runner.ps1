[CmdletBinding()]
param([string]$InstallRoot = "$env:ProgramFiles\Novora", [string]$DataRoot = "$env:ProgramData\Novora", [string]$DesktopPath, [string]$StagingRoot, [string]$TargetVersion, [string]$CleanupPath, [switch]$Silent, [switch]$Headless, [switch]$FullInstall, [switch]$RepairOnly, [switch]$PrepareOnly, [switch]$DeployStagedOnly, [switch]$ClearStagingOnly, [switch]$QuarantineStagingOnly, [switch]$CurrentStagingOnly, [switch]$CleanupOnly, [switch]$RecoveryOnly, [switch]$Rollback, [switch]$CurrentAttemptOnly, [switch]$LockAlreadyHeld, [switch]$UninstallOnly)
$ErrorActionPreference = 'Stop'
$ownsProgressDirectory = -not $env:NOVORA_PROGRESS_FILE
$directory = if ($ownsProgressDirectory) { Join-Path ([IO.Path]::GetTempPath()) ("novora-install-" + [Guid]::NewGuid().ToString('N')) } else { $null }
if ($directory) { New-Item -ItemType Directory -Path $directory | Out-Null }
$progressPath = if ($env:NOVORA_PROGRESS_FILE) { [IO.Path]::GetFullPath($env:NOVORA_PROGRESS_FILE) } else { Join-Path $directory 'progress.json' }
New-Item -ItemType Directory -Force -Path ([IO.Path]::GetDirectoryName($progressPath)) | Out-Null
$script:worker = $null
$script:step = 0
$script:exitCode = 1
$script:failed = $false
$script:watch = [Diagnostics.Stopwatch]::StartNew()
$script:recoveryMarkerAtStart = Test-Path -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -PathType Leaf
$script:fullInstallRollback = $false
function Quote([string]$Value) {
  if ($null -eq $Value) { return "''" }
  return "'" + $Value.Replace("'", "''") + "'"
}
$runtimeCommand = @'
$runtime = __RUNTIME_PATH__
$logDirectory = __LOG_PATH__
New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
$checkLog = Join-Path $logDirectory 'runtime-check.log'
function Write-RuntimeStatus([string]$Message) {
  # AppendAllText never emits a BOM; Add-Content -Encoding UTF8 creates one on PowerShell 5.1.
  [IO.File]::AppendAllText($checkLog, (("{0:o} {1}" -f [DateTime]::Now, $Message) + "`r`n"), (New-Object Text.UTF8Encoding($false)))
  Write-NovoraProgress -Stage runtime -Item $Message
}
if (-not (Test-Path -LiteralPath $runtime)) { throw "缺少 Windows x64 运行库安装文件：$runtime" }
$bundledText = [Diagnostics.FileVersionInfo]::GetVersionInfo($runtime).FileVersion
$bundledVersion = $null
if ($bundledText -match '(\d+\.\d+\.\d+(?:\.\d+)?)') { $bundledVersion = [version]($Matches[1] + $(if ($Matches[1].Split('.').Count -eq 3) { '.0' } else { '' })) }
$installedVersion = $null
foreach ($view in @([Microsoft.Win32.RegistryView]::Registry64, [Microsoft.Win32.RegistryView]::Registry32)) {
  $registry = $null; $key = $null
  try {
    $registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)
    $key = $registry.OpenSubKey('SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64')
    if ($key -and [int]$key.GetValue('Installed', 0) -eq 1) {
      $text = [string]$key.GetValue('Version', '')
      if ($text -match '(\d+\.\d+\.\d+(?:\.\d+)?)') {
        $candidate = [version]($Matches[1] + $(if ($Matches[1].Split('.').Count -eq 3) { '.0' } else { '' }))
        if (-not $installedVersion -or $candidate -gt $installedVersion) { $installedVersion = $candidate }
      }
    }
  } catch { Write-RuntimeStatus ("无法读取 x64 运行库版本，将交由安装程序判断：" + $_.Exception.Message) }
  finally { if ($key) { $key.Dispose() }; if ($registry) { $registry.Dispose() } }
}
if ($bundledVersion -and $installedVersion -and $installedVersion -ge $bundledVersion) {
  Write-RuntimeStatus "已安装兼容 x64 运行库 $installedVersion（随包 $bundledVersion），跳过安装"
} else {
  Write-RuntimeStatus "安装 Windows x64 运行库（已安装：$installedVersion；随包：$bundledVersion）"
  $runtimeLog = Join-Path $logDirectory 'vc-runtime-install.log'
  $arguments = '/install /quiet /norestart /log "' + $runtimeLog + '"'
  $p = Start-Process -FilePath $runtime -ArgumentList $arguments -WindowStyle Hidden -PassThru
  $runtimeWatch = [Diagnostics.Stopwatch]::StartNew()
  while (-not $p.WaitForExit(1000)) {
    Write-NovoraProgress -Stage runtime -Item '等待 Windows x64 运行库安装' -ElapsedSeconds ([int]$runtimeWatch.Elapsed.TotalSeconds) -TimeoutSeconds 300
    if ($runtimeWatch.Elapsed.TotalSeconds -ge 300) {
      if (-not $p.HasExited) { Stop-NovoraProcessTree -ProcessId $p.Id }
      try { $p.WaitForExit(5000) } catch { }
      $p.Dispose()
      throw "运行库安装超过 300 秒。Windows Installer 可能仍在运行，请先检查 $runtimeLog，确认其结束后再重试。"
    }
  }
  $p.Refresh()
  Write-RuntimeStatus "Windows x64 运行库安装结束，退出码 $($p.ExitCode)；详细日志：$runtimeLog"
  if ($p.ExitCode -notin @(0,1638,3010)) { throw "Windows x64 运行库安装失败（退出码 $($p.ExitCode)）。详细日志：$runtimeLog" }
}
'@
$runtimeCommand = $runtimeCommand.Replace('__RUNTIME_PATH__', (Quote (Join-Path $InstallRoot 'vc_redist.x64.exe'))).Replace('__LOG_PATH__', (Quote (Join-Path $DataRoot 'logs')))
$clearStagingCommand = @'
$target = __TARGET_PATH__
$installRoot = __INSTALL_ROOT__
$targetVersion = __TARGET_VERSION__
$stagingParent = [IO.Path]::GetFullPath((Join-Path $installRoot '.novora-staging')).TrimEnd('\')
$cleanupMode = __CLEANUP_MODE__
$lastCleanupProgress = 0L
$removed = 0
$watch = [Diagnostics.Stopwatch]::StartNew()
$target = [IO.Path]::GetFullPath($target).TrimEnd('\')
if (-not $target.StartsWith($stagingParent + '\', [StringComparison]::OrdinalIgnoreCase)) { throw '暂存清理路径不在受控安装目录内。' }
$relativeTarget = $target.Substring(($stagingParent + '\').Length)
if ($relativeTarget.Contains('\')) { throw '暂存清理路径必须是受控目录的直接子目录。' }
if (Test-Path -LiteralPath $stagingParent -PathType Leaf) { throw '暂存父路径被文件占用，拒绝清理。' }
if (Test-Path -LiteralPath $stagingParent -PathType Container) {
  $parentAttributes = [IO.File]::GetAttributes($stagingParent)
  if (($parentAttributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '暂存父目录是重解析点，拒绝清理。' }
}
if ($cleanupMode -eq 'staging') {
    if ($relativeTarget -notmatch ('^' + [regex]::Escape($targetVersion) + '(?:-\d+-\d+)?$')) { throw '暂存清理路径与当前安装版本不匹配。' }
} elseif ($targetVersion -notmatch '^\d+\.\d+\.\d+$' -or $relativeTarget -notmatch ('^\.cleanup-' + [regex]::Escape($targetVersion) + '-[0-9a-f]{32}$')) {
  throw '后台清理路径名称无效，拒绝清理。'
}
if (Test-Path -LiteralPath $target -PathType Leaf) { throw '暂存清理路径不是目录，拒绝清理。' }
if (Test-Path -LiteralPath $target) {
  $removed = 0
  $directories = New-Object 'System.Collections.Generic.List[string]'
  $pending = New-Object 'System.Collections.Generic.Stack[string]'
  $attributes = [IO.File]::GetAttributes($target)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '后台清理目录是重解析点，拒绝清理。' }
  $pending.Push($target)
  while ($pending.Count -gt 0) {
    $directory = $pending.Pop()
    $directories.Add($directory)
    foreach ($entry in [IO.Directory]::GetFileSystemEntries($directory)) {
      $entryAttributes = [IO.File]::GetAttributes($entry)
      if (($entryAttributes -band [IO.FileAttributes]::Directory) -ne 0 -and ($entryAttributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
        $pending.Push($entry)
      } elseif (($entryAttributes -band [IO.FileAttributes]::Directory) -ne 0) {
        [IO.Directory]::Delete($entry)
        $removed++
      } else {
        [IO.File]::Delete($entry)
        $removed++
      }
      if ($watch.ElapsedMilliseconds -ge $lastCleanupProgress + 500) {
        $relative = $entry.Substring($target.Length).TrimStart('\')
        Write-NovoraProgress -Stage cleanup -Item ("清理暂存内容：$relative") -Current $removed -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds)
        $lastCleanupProgress = $watch.ElapsedMilliseconds
      }
    }
  }
  foreach ($directory in ($directories | Sort-Object Length -Descending)) {
    [IO.Directory]::Delete($directory)
    $removed++
    if ($watch.ElapsedMilliseconds -ge $lastCleanupProgress + 500) {
      Write-NovoraProgress -Stage cleanup -Item ("移除暂存目录：" + $directory.Substring($target.Length).TrimStart('\')) -Current $removed -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds)
      $lastCleanupProgress = $watch.ElapsedMilliseconds
    }
  }
}
if (Test-Path -LiteralPath $target) { throw '暂存目录未能完整清理。' }
Write-NovoraProgress -Stage cleanup -Item '同版本暂存目录已清理' -Status succeeded -Current $removed -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds)
'@
$cleanupTarget = if ($CleanupOnly) { $CleanupPath } else { $StagingRoot }
$cleanupMode = if ($CleanupOnly) { 'cleanup' } else { 'staging' }
$clearStagingCommand = $clearStagingCommand.Replace('__TARGET_PATH__', (Quote $cleanupTarget)).Replace('__INSTALL_ROOT__', (Quote $InstallRoot)).Replace('__TARGET_VERSION__', (Quote $TargetVersion)).Replace('__CLEANUP_MODE__', (Quote $cleanupMode))
$quarantineCommand = @'
$installRoot = __INSTALL_ROOT__
$dataRoot = __DATA_ROOT__
$targetVersion = __TARGET_VERSION__
$stagingParent = [IO.Path]::GetFullPath((Join-Path $installRoot '.novora-staging')).TrimEnd('\')
$target = [IO.Path]::GetFullPath(__STAGING_ROOT__).TrimEnd('\')
$runnerPath = __RUNNER_PATH__
if ($targetVersion -notmatch '^\d+\.\d+\.\d+$') { throw '产品版本格式无效，拒绝重命名暂存目录。' }
$relativeTarget = $target.Substring(($stagingParent + '\').Length)
if ($relativeTarget -notmatch ('^' + [regex]::Escape($targetVersion) + '(?:-\d+-\d+)?$')) { throw '暂存重命名路径与当前安装版本不匹配。' }
$cleanupTargets = New-Object 'System.Collections.Generic.List[string]'
if (Test-Path -LiteralPath $stagingParent -PathType Leaf) { throw '暂存父路径被文件占用，拒绝操作。' }
if (Test-Path -LiteralPath $stagingParent -PathType Container) {
  $parentAttributes = [IO.File]::GetAttributes($stagingParent)
  if (($parentAttributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '暂存父目录是重解析点，拒绝操作。' }
  if (-not __CURRENT_STAGING_ONLY__) {
    $cleanupPattern = '^\.cleanup-' + [regex]::Escape($targetVersion) + '-[0-9a-f]{32}$'
    foreach ($candidate in Get-ChildItem -LiteralPath $stagingParent -Directory -Force) {
      $candidatePath = [IO.Path]::GetFullPath($candidate.FullName).TrimEnd('\')
      if ($candidate.Name -match $cleanupPattern -and $candidatePath.StartsWith($stagingParent + '\', [StringComparison]::OrdinalIgnoreCase)) {
        $cleanupTargets.Add($candidatePath)
      }
    }
  }
}
if (Test-Path -LiteralPath $target -PathType Leaf) { throw '暂存路径已被文件占用，拒绝重命名。' }
if (Test-Path -LiteralPath $target -PathType Container) {
  $attributes = [IO.File]::GetAttributes($target)
  if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw '暂存目录是重解析点，拒绝重命名。' }
  $quarantine = Join-Path $stagingParent ('.cleanup-' + $targetVersion + '-' + [Guid]::NewGuid().ToString('N'))
  [IO.Directory]::Move($target, $quarantine)
  $cleanupTargets.Add([IO.Path]::GetFullPath($quarantine).TrimEnd('\'))
  Write-NovoraProgress -Stage cleanup -Item '同版本暂存目录已快速重命名，准备后台清理' -Current 1 -Total 1
}
function New-NovoraStagingCleanupStart([string]$CleanupTarget) {
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $start.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (ConvertTo-NovoraNativeArgument $runnerPath) +
    ' -InstallRoot ' + (ConvertTo-NovoraNativeArgument $installRoot) +
    ' -DataRoot ' + (ConvertTo-NovoraNativeArgument $dataRoot) +
    ' -TargetVersion ' + (ConvertTo-NovoraNativeArgument $targetVersion) +
    ' -CleanupOnly -CleanupPath ' + (ConvertTo-NovoraNativeArgument $CleanupTarget) + ' -LockAlreadyHeld -Silent'
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  if ($start.EnvironmentVariables.ContainsKey('NOVORA_PROGRESS_FILE')) { [void]$start.EnvironmentVariables.Remove('NOVORA_PROGRESS_FILE') }
  return $start
}
function Invoke-NovoraStagingCleanupFallback([string]$CleanupTarget) {
  $fallback = New-NovoraStagingCleanupStart $CleanupTarget
  $child = [Diagnostics.Process]::Start($fallback)
  if (-not $child) { throw '后台暂存清理进程未能启动，且同步清理也未能启动。' }
  try {
    $child.WaitForExit()
    if ($child.ExitCode -ne 0) { throw "同步暂存清理失败（退出码 $($child.ExitCode)）。" }
  } finally { $child.Dispose() }
}
function Start-NovoraStagingCleanup([string]$CleanupTarget) {
  $start = New-NovoraStagingCleanupStart $CleanupTarget
  try {
    $child = [Diagnostics.Process]::Start($start)
    if (-not $child) { throw '后台暂存清理进程未能启动。' }
    $child.Dispose()
  } catch {
    Write-NovoraProgress -Stage cleanup -Item '后台清理启动失败，正在同步清理暂存目录' -Message $_.Exception.Message
    Invoke-NovoraStagingCleanupFallback $CleanupTarget
  }
}
foreach ($cleanupTarget in $cleanupTargets) { Start-NovoraStagingCleanup $cleanupTarget }
Write-NovoraProgress -Stage cleanup -Item ("后台暂存清理已启动（$($cleanupTargets.Count) 个目录）") -Status succeeded -Current $cleanupTargets.Count -Total $cleanupTargets.Count
'@
$currentStagingOnlyLiteral = if ($CurrentStagingOnly) { '$true' } else { '$false' }
$quarantineCommand = $quarantineCommand.Replace('__CURRENT_STAGING_ONLY__', $currentStagingOnlyLiteral).Replace('__INSTALL_ROOT__', (Quote $InstallRoot)).Replace('__DATA_ROOT__', (Quote $DataRoot)).Replace('__TARGET_VERSION__', (Quote $TargetVersion)).Replace('__STAGING_ROOT__', (Quote $StagingRoot)).Replace('__RUNNER_PATH__', (Quote (Join-Path $PSScriptRoot 'install-runner.ps1')))
$steps = @(
  @{ Label = '检查并安装 Windows 运行库'; RetrySafe = $true; Command = $runtimeCommand },
  @{ Label = '完成基础安装（数据库与服务交由初始化）'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $InstallRoot 'install.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-NoTray') + ',' + (Quote '-NoInitialize') + ',' + (Quote '-NoShortcuts') + ',' + (Quote '-Quiet') + ',' + (Quote '-LockAlreadyHeld') + ')' },
  @{ Label = '创建桌面和开始菜单快捷方式'; RetrySafe = $true; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $InstallRoot 'shortcuts.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DesktopPath') + ',' + (Quote $DesktopPath) + ')' }
)
if ($DeployStagedOnly) {
  if (-not $StagingRoot) { throw '暂存目录未指定。' }
  $deployScript = Join-Path $PSScriptRoot 'deploy-staged-payload.ps1'
  $steps = @(@{ Label = '校验并切换暂存程序文件'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $deployScript) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-StagingRoot') + ',' + (Quote $StagingRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ') -TimeoutSeconds 2400' })
} elseif ($PrepareOnly) {
  $prepareScript = Join-Path $PSScriptRoot 'prepare-install.ps1'
  $steps = @(@{ Label = '创建保护备份、校验数据版本并停止服务'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $prepareScript) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-LockAlreadyHeld') + ') -TimeoutSeconds 2400' })
} elseif ($FullInstall) {
  if (-not $StagingRoot) { throw '完整安装缺少暂存目录。' }
  $prepareScript = Join-Path $PSScriptRoot 'prepare-install.ps1'
  $deployScript = Join-Path $PSScriptRoot 'deploy-staged-payload.ps1'
  $steps = @(
    @{ Label = '创建保护备份、校验数据版本并停止必要服务'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $prepareScript) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-StagingRoot') + ',' + (Quote $StagingRoot) + ',' + (Quote '-LockAlreadyHeld') + ') -TimeoutSeconds 2400' }
    @{ Label = '校验并切换暂存程序文件'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $deployScript) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-StagingRoot') + ',' + (Quote $StagingRoot) + ',' + (Quote '-DataRoot') + ') -TimeoutSeconds 2400' }
    @{ Label = '完成基础安装（数据库与服务交由初始化）'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $InstallRoot 'install.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-NoTray') + ',' + (Quote '-NoInitialize') + ',' + (Quote '-NoShortcuts') + ',' + (Quote '-Quiet') + ',' + (Quote '-LockAlreadyHeld') + ')' }
    @{ Label = '创建桌面和开始菜单快捷方式'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $InstallRoot 'shortcuts.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DesktopPath') + ',' + (Quote $DesktopPath) + ')' }
    @{ Label = '提交安装并恢复原服务运行状态'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $PSScriptRoot 'restore-install-services.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-LockAlreadyHeld') + ') -TimeoutSeconds 1200' }
  )
} elseif ($RepairOnly) {
  if (-not $StagingRoot -and -not $Rollback) { throw '修复缺少暂存目录。' }
  $repairScript = Join-Path $PSScriptRoot 'repair-install.ps1'
  $repairArguments = @('-InstallRoot', $InstallRoot, '-DataRoot', $DataRoot, '-LockAlreadyHeld')
  if ($StagingRoot) { $repairArguments += @('-StagingRoot', $StagingRoot) }
  if ($Rollback) { $repairArguments += '-Rollback' }
  $argumentList = ($repairArguments | ForEach-Object { Quote $_ }) -join ','
  $steps = @(@{ Label = if ($Rollback) { '回退失败的修复操作' } else { '恢复程序文件并修复服务注册（不启动服务）' }; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $repairScript) + ' -ScriptArguments @(' + $argumentList + ') -TimeoutSeconds 1200' })
}
if ($UninstallOnly) {
  $steps = @(@{ Label = '停止并移除 Novora 服务（保留数据）'; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote (Join-Path $InstallRoot 'uninstall.ps1')) + ' -ScriptArguments @(' + (Quote '-InstallRoot') + ',' + (Quote $InstallRoot) + ',' + (Quote '-DataRoot') + ',' + (Quote $DataRoot) + ',' + (Quote '-LockAlreadyHeld') + ')' })
}
if ($ClearStagingOnly) {
  if (-not $StagingRoot -or -not $TargetVersion) { throw '暂存目录清理缺少目标路径或产品版本。' }
  $steps = @(@{ Label = '清理上次遗留的同版本暂存文件'; RetrySafe = $true; Command = $clearStagingCommand })
}
if ($CleanupOnly) {
  if (-not $CleanupPath) { throw '后台清理缺少受控目录路径。' }
  $steps = @(@{ Label = '后台清理已重命名的暂存目录'; RetrySafe = $true; Command = $clearStagingCommand })
}
if ($QuarantineStagingOnly) {
  if (-not $StagingRoot -or -not $TargetVersion) { throw '暂存重命名缺少目标路径或产品版本。' }
  $steps = @(@{ Label = '快速重命名暂存目录并启动后台清理'; RetrySafe = $false; Command = $quarantineCommand })
}
if ($RecoveryOnly) {
  $recoveryArguments = @('-InstallRoot', $InstallRoot, '-DataRoot', $DataRoot, '-LockAlreadyHeld', '-CurrentAttemptOnly')
  if ($Rollback) { $recoveryArguments += '-Rollback' }
  $argumentList = ($recoveryArguments | ForEach-Object { Quote $_ }) -join ','
  $recoveryScript = Join-Path $PSScriptRoot 'restore-install-services.ps1'
  $steps = @(@{ Label = if ($Rollback) { '恢复原程序和服务状态' } else { '验证新程序并恢复原服务状态' }; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $recoveryScript) + ' -ScriptArguments @(' + $argumentList + ') -TimeoutSeconds 1200' })
}
$script:fullInstallFailure = 0
function Start-FullInstallRollback {
  param([int]$FailureExitCode)
  $script:fullInstallFailure = if ($FailureExitCode -ne 0) { $FailureExitCode } else { 1 }
  $script:fullInstallRollback = $true
  $recoveryScript = Join-Path $PSScriptRoot 'restore-install-services.ps1'
  $arguments = @('-InstallRoot', $InstallRoot, '-DataRoot', $DataRoot, '-LockAlreadyHeld', '-CurrentAttemptOnly', '-Rollback')
  $quoted = ($arguments | ForEach-Object { Quote $_ }) -join ','
  $script:steps = @(@{ Label = '安装失败，恢复旧程序与原服务状态'; RetrySafe = $false; Command = 'Invoke-NovoraPowerShellScript -FilePath ' + (Quote $recoveryScript) + ' -ScriptArguments @(' + $quoted + ') -TimeoutSeconds 2400' })
  $script:step = 0
}
# Inno owns the same OS mutex across file deployment. Direct runner invocation
# instead acquires it below and keeps ownership on this UI thread.
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
$runnerMaintenance = $null
function Start-Step {
  $script:failed = $false
  Remove-Item -LiteralPath $progressPath -Force -ErrorAction SilentlyContinue
  $script:watch.Restart()
  $guard = ''
  if (-not $RecoveryOnly -and -not $CleanupOnly) {
    $guard = 'Assert-NovoraUpdateReady ' + (Quote $InstallRoot) + '; '
    $currentFullInstallRecovery = $FullInstall -and -not $script:recoveryMarkerAtStart -and ($script:fullInstallRollback -or (Test-Path -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -PathType Leaf))
    if (-not $UninstallOnly -and -not $RepairOnly -and -not $ClearStagingOnly -and -not $QuarantineStagingOnly -and -not $currentFullInstallRecovery) { $guard += 'Assert-NovoraInstallRecoveryReady ' + (Quote $DataRoot) + '; ' }
    if (-not $UninstallOnly -and -not $RepairOnly) {
      $guard += 'Assert-NovoraFullInstall ' + (Quote $InstallRoot)
      if ($TargetVersion) { $guard += ' -TargetVersion ' + (Quote $TargetVersion) }
      $guard += '; '
    }
    if (-not $PrepareOnly -and -not $RepairOnly -and -not $UninstallOnly -and -not $ClearStagingOnly -and -not $QuarantineStagingOnly -and (-not $FullInstall -or $script:step -gt 0)) { $guard += 'Update-NovoraInstallJournal -DataRoot ' + (Quote $DataRoot) + ' -Phase deploying | Out-Null; ' }
  }
  $command = '$ErrorActionPreference="Stop"; $env:NOVORA_PROGRESS_FILE=' + (Quote $progressPath) + '; . ' + (Quote (Join-Path $PSScriptRoot 'operation-progress.ps1')) + '; try { ' + $guard + $steps[$script:step].Command + '; exit 0 } catch { Write-NovoraProgress -Stage install -Item ' + (Quote $steps[$script:step].Label) + ' -Status failed -Message $_.Exception.Message; exit 1 }'
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $start.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $encoded"
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $script:worker = [Diagnostics.Process]::Start($start)
}
function Read-Progress {
  if (Test-Path -LiteralPath $progressPath) {
    try { return ([IO.File]::ReadAllText($progressPath) | ConvertFrom-Json) } catch { }
  }
  return $null
}
function Test-CurrentStepRetryAllowed {
  if (-not $env:NOVORA_MAINTENANCE_CONTROL_FILE -or $Silent -or $UninstallOnly -or $RepairOnly -or $PrepareOnly -or $RecoveryOnly -or $Rollback) { return $false }
  if ($steps[$script:step].RetrySafe -ne $true) { return $false }
  if (Test-Path -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -PathType Leaf) { return $false }
  return $true
}
function Wait-ForMaintenanceDecision([int]$FailureExitCode) {
  $decisionPath = $env:NOVORA_MAINTENANCE_DECISION_FILE
  $controlPath = $env:NOVORA_MAINTENANCE_CONTROL_FILE
  if (-not $decisionPath -or -not $controlPath) { return 'exit' }
  $retryAllowed = Test-CurrentStepRetryAllowed
  $decision = [ordered]@{ awaitingDecision = $true; retryAllowed = $retryAllowed; step = $script:step; exitCode = $FailureExitCode }
  $temporary = "$decisionPath.tmp"
  [IO.File]::WriteAllText($temporary, ($decision | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $temporary -Destination $decisionPath -Force
  while ($true) {
    if (Test-Path -LiteralPath $controlPath -PathType Leaf) {
      $signal = [IO.File]::ReadAllText($controlPath).Trim()
      Remove-Item -LiteralPath $controlPath -Force -ErrorAction SilentlyContinue
      if ($signal -eq 'exit') { return 'exit' }
      if ($signal -eq 'retry' -and $retryAllowed -and (Test-CurrentStepRetryAllowed)) { return 'retry' }
    }
    Start-Sleep -Milliseconds 250
  }
}
function Mark-StepTimeout([string]$Reason) {
  if ($UninstallOnly -or $CleanupOnly) { return $true }
  return [bool](Mark-NovoraInstallTimeout -DataRoot $DataRoot -Reason $Reason)
}
try {
  if (-not $LockAlreadyHeld) { $runnerMaintenance = Enter-NovoraMaintenance $InstallRoot $DataRoot -AllowInstallRecovery:$RecoveryOnly }
  # Each step runs a child PowerShell whose own script waits are bounded at 1200 s;
  # this outer bound catches a child that ignores them and never returns.
  $script:stepTimeoutSeconds = if ($PrepareOnly -or $DeployStagedOnly -or $ClearStagingOnly -or $QuarantineStagingOnly -or $CleanupOnly) { 2700 } else { 1500 }
  if ($Silent -or $Headless) {
    while ($script:step -lt $steps.Count) {
      Start-Step
      while (-not $script:worker.WaitForExit(1000)) {
        if ($script:watch.Elapsed.TotalSeconds -ge $script:stepTimeoutSeconds) {
          $reason = "此步骤超过 $script:stepTimeoutSeconds 秒未完成，已停止等待并结束该步骤进程。"
          Stop-NovoraProcessTree -ProcessId $script:worker.Id
          $script:worker.WaitForExit(5000) | Out-Null
          $journalSaved = Mark-StepTimeout $reason
          $recovery = if ($journalSaved) { '恢复记录已保留，请执行回退或重试。' } else { '恢复记录未能写入，请检查数据目录权限和日志后再手动恢复。' }
          Write-NovoraProgress -Stage install -Item $steps[$script:step].Label -Status failed -Message ($reason + $recovery)
          exit 1
        }
      }
      if ($script:worker.ExitCode -ne 0) {
        $failureExitCode = $script:worker.ExitCode
        $script:worker.Dispose()
        $script:worker = $null
        if ($FullInstall -and -not $Rollback -and $script:fullInstallFailure -eq 0 -and -not $script:recoveryMarkerAtStart -and (Test-Path -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -PathType Leaf)) {
          Start-FullInstallRollback $failureExitCode
          continue
        }
        if (-not $Silent -and $env:NOVORA_MAINTENANCE_CONTROL_FILE) {
          $decision = Wait-ForMaintenanceDecision $failureExitCode
          if ($decision -eq 'retry') { continue }
        }
        exit $failureExitCode
      }
      $script:worker.Dispose()
      $script:step++
    }
    exit $(if ($script:fullInstallFailure -ne 0) { $script:fullInstallFailure } else { 0 })
  }
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  [Windows.Forms.Application]::EnableVisualStyles()
  $form = New-Object Windows.Forms.Form
  $form.Text = 'Novora · 服务安装'
  $form.ClientSize = New-Object Drawing.Size(600, 295)
  $form.AutoScaleMode = 'Dpi'
  $form.StartPosition = 'CenterScreen'
  $form.FormBorderStyle = 'FixedDialog'
  $form.MaximizeBox = $false
  $form.TopMost = $true
  $form.ShowInTaskbar = $true
  $heading = New-Object Windows.Forms.Label
  $heading.SetBounds(24, 22, 552, 30)
  $heading.Font = New-Object Drawing.Font('Microsoft YaHei UI', 13)
  $item = New-Object Windows.Forms.Label
  $item.SetBounds(24, 64, 552, 42)
  $bar = New-Object Windows.Forms.ProgressBar
  $bar.SetBounds(24, 114, 552, 12)
  $bar.Style = 'Marquee'
  $detail = New-Object Windows.Forms.Label
  $detail.SetBounds(24, 140, 552, 75)
  $logs = New-Object Windows.Forms.Button
  $logs.Text = '查看日志'
  $logs.SetBounds(24, 237, 110, 34)
  $logs.Add_Click({ Start-Process explorer.exe -ArgumentList ('"' + (Join-Path $DataRoot 'logs') + '"') })
  $retry = New-Object Windows.Forms.Button
  $retry.Text = '重试当前步骤'
  $retry.SetBounds(314, 237, 130, 34)
  $retry.Enabled = $false
  $retry.Add_Click({ $retry.Enabled = $false; $close.Enabled = $false; $bar.Style = 'Marquee'; Start-Step })
  $close = New-Object Windows.Forms.Button
  $close.Text = '退出此步骤'
  $close.SetBounds(458, 237, 118, 34)
  $close.Enabled = $false
  $close.Add_Click({ $form.Close() })
  $form.Controls.AddRange(@($heading, $item, $bar, $detail, $logs, $retry, $close))
  $form.Add_FormClosing({ param($sender, $event) if ($script:worker -and -not $script:worker.HasExited) { $event.Cancel = $true; $detail.Text = '正在配置服务，请等待此步骤完成后退出。' } })
  $timer = New-Object Windows.Forms.Timer
  $timer.Interval = 350
  $timer.Add_Tick({
    try {
      if ($script:failed) { return }
      $heading.Text = "步骤 $($script:step + 1) / $($steps.Count) · $($steps[$script:step].Label)"
      $event = Read-Progress
      $item.Text = if ($event) { $event.item } else { $steps[$script:step].Label }
      $hasByteProgress = $event -and [Int64]$event.bytesTotal -gt 0
      $hasStepProgress = $event -and $null -ne $event.total -and [int]$event.total -gt 0
      if ($hasByteProgress) {
        $bar.Style = 'Continuous'
        $bar.Value = [Math]::Min(100, [Math]::Max(0, [int][Math]::Floor(([double]$event.bytesCurrent / [double]$event.bytesTotal) * 100)))
      } elseif ($hasStepProgress) {
        $bar.Style = 'Continuous'
        $bar.Value = [Math]::Min(100, [Math]::Max(0, [int][Math]::Floor(([double]$event.current / [double]$event.total) * 100)))
      } elseif ($bar.Style -ne 'Marquee') {
        $bar.Style = 'Marquee'
      }
      $progressText = if ($event -and [int]$event.filesTotal -gt 0) { " · 文件 $($event.filesCurrent) / $($event.filesTotal)" } elseif ($hasStepProgress) { " · $($event.current) / $($event.total)" } else { '' }
      $bytesText = if ($event -and [Int64]$event.bytesTotal -gt 0) { " · 已处理 $([Math]::Round(([double]$event.bytesCurrent / 1MB), 1)) / $([Math]::Round(([double]$event.bytesTotal / 1MB), 1)) MB" } else { '' }
      $timeoutText = if ($event -and $event.timeoutSeconds -gt 0) { " · 当前检查上限 $($event.timeoutSeconds) 秒" } else { ' · 请保持此窗口打开' }
      $detail.Text = "已等待 $([int]$script:watch.Elapsed.TotalSeconds) 秒$progressText$bytesText$timeoutText"
      # Bound the UI path too: without this the window stays uncloseable forever
      # because FormClosing refuses while the worker lives.
      if ($script:worker -and -not $script:worker.HasExited -and $script:watch.Elapsed.TotalSeconds -ge $script:stepTimeoutSeconds) {
        $script:timeoutReason = "此步骤超过 $script:stepTimeoutSeconds 秒未完成，已停止等待并结束该步骤进程。"
        Stop-NovoraProcessTree -ProcessId $script:worker.Id
        $script:worker.WaitForExit(5000) | Out-Null
        $journalSaved = Mark-StepTimeout $script:timeoutReason
        if (-not $journalSaved) { $script:timeoutReason += ' 恢复记录未能写入，请检查数据目录权限和日志后再手动恢复。' }
      }
      if (-not $script:worker.HasExited) { return }
      $code = $script:worker.ExitCode
      $script:worker.Dispose()
      $script:worker = $null
      if ($code -ne 0) {
        if ($FullInstall -and -not $Rollback -and $script:fullInstallFailure -eq 0 -and -not $script:recoveryMarkerAtStart -and (Test-Path -LiteralPath (Join-Path $DataRoot 'config\windows-install-recovery.json') -PathType Leaf)) {
          Start-FullInstallRollback $code
          Start-Step
          return
        }
        $script:failed = $true
        $bar.Style = 'Continuous'; $bar.Value = 0
        $failureMessage = if ($script:timeoutReason) { $script:timeoutReason } elseif ($event.message) { $event.message } else { '请查看日志，处理后重试。' }
        $detail.Text = "此步骤未完成（退出码 $code）。`r`n$failureMessage"
        $script:timeoutReason = $null
        $retry.Enabled = $true; $close.Enabled = $true
        return
      }
      $script:step++
      if ($script:step -eq $steps.Count) { $script:exitCode = if ($script:fullInstallFailure -ne 0) { $script:fullInstallFailure } else { 0 }; $timer.Stop(); $form.Close(); return }
      Start-Step
    } catch {
      $script:failed = $true
      $detail.Text = '进度显示失败：' + $_.Exception.Message
      $close.Enabled = $true
    }
  })
  $form.Add_Shown({ Start-Step; $timer.Start() })
  $form.ShowDialog() | Out-Null
  $timer.Dispose(); $form.Dispose()
} finally {
  if ($runnerMaintenance) { $runnerMaintenance.ReleaseMutex(); $runnerMaintenance.Dispose() }
  if ($script:worker) { $script:worker.Dispose() }
  if ($ownsProgressDirectory) {
    foreach ($path in @($progressPath, "$progressPath.tmp")) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    if ($directory -and (Test-Path -LiteralPath $directory)) { Remove-Item -LiteralPath $directory -ErrorAction SilentlyContinue }
  }
}
exit $script:exitCode
