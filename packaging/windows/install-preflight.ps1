[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$InstallRoot,
  [Parameter(Mandatory = $true)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
$findings = [System.Collections.Generic.List[string]]::new()

function Test-SamePath([string]$First, [string]$Second) {
  $firstFull = [IO.Path]::GetFullPath($First)
  $secondFull = [IO.Path]::GetFullPath($Second)
  if ($firstFull -ne [IO.Path]::GetPathRoot($firstFull)) { $firstFull = $firstFull.TrimEnd('\') }
  if ($secondFull -ne [IO.Path]::GetPathRoot($secondFull)) { $secondFull = $secondFull.TrimEnd('\') }
  return $firstFull.Equals($secondFull, [StringComparison]::OrdinalIgnoreCase)
}

function Write-PreflightLog([string[]]$Lines) {
  $logDirectory = Join-Path $DataRoot 'logs'
  $log = Join-Path $logDirectory 'install-preflight.log'
  try {
    New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
    [IO.File]::AppendAllLines($log, $Lines, (New-Object Text.UTF8Encoding($false)))
    return $log
  } catch {
    $fallback = Join-Path $env:TEMP 'Novora-install-preflight.log'
    [IO.File]::AppendAllLines($fallback, $Lines, (New-Object Text.UTF8Encoding($false)))
    return $fallback
  }
}

try {
  # 检查 Novora 专属标记，避免将未完成状态误判为全新安装
  $updaterState = Join-Path $InstallRoot 'updater\state.json'
  if (Test-Path -LiteralPath $updaterState -PathType Leaf -ErrorAction Stop) {
    $findings.Add('发现未完成的更新状态；请先恢复上一可用版本或清理 updater/state.json。')
  }
  $stagingDir = Join-Path $InstallRoot '.novora-staging'
  if (Test-Path -LiteralPath $stagingDir -PathType Container -ErrorAction Stop) {
    $findings.Add('发现暂存目录 .novora-staging；请先完成或清理暂存内容。')
  }
  $versionsDir = Join-Path $InstallRoot 'versions'
  if (Test-Path -LiteralPath $versionsDir -PathType Container -ErrorAction Stop) {
    $stagedVersions = Get-ChildItem -LiteralPath $versionsDir -ErrorAction Stop | Where-Object { $_.Name -match '\.staging-' }
    if ($stagedVersions.Count -gt 0) {
      $findings.Add("发现未完成的版本暂存目录；请先完成更新或清理：$($stagedVersions -join ', ')")
    }
  }

  foreach ($relativePath in @(
    'package.json', 'active-version.json', 'NovoraServiceHost.exe', 'NovoraLauncher.exe',
    'NovoraTray.exe', 'runtime\node.exe', 'postgres\bin\pg_ctl.exe', 'server-build\server\serve.js'
  )) {
    if (Test-Path -LiteralPath (Join-Path $InstallRoot $relativePath) -PathType Leaf -ErrorAction Stop) {
      $findings.Add("安装目标已包含 Novora 文件：$relativePath。")
      break
    }
  }

  $recoveryPath = Join-Path $DataRoot 'config\windows-install-recovery.json'
  if (Test-Path -LiteralPath $recoveryPath -PathType Leaf -ErrorAction Stop) {
    $findings.Add('发现未完成的安装恢复记录；请先使用匹配的 restore-install-services.ps1 恢复。')
  }
  if (Test-Path -LiteralPath $DataRoot -ErrorAction Stop) {
    $dataEntries = @(Get-ChildItem -LiteralPath $DataRoot -Force -ErrorAction Stop)
    $onlyPreflightLog = $dataEntries.Count -eq 1 -and $dataEntries[0].PSIsContainer -and $dataEntries[0].Name -eq 'logs'
    if ($onlyPreflightLog) {
      $logEntries = @(Get-ChildItem -LiteralPath $dataEntries[0].FullName -Force -ErrorAction Stop)
      $onlyPreflightLog = $logEntries.Count -eq 1 -and -not $logEntries[0].PSIsContainer -and $logEntries[0].Name -eq 'install-preflight.log'
    }
    if ($dataEntries.Count -gt 0 -and -not $onlyPreflightLog) {
      $findings.Add('ProgramData\Novora 已有内容；为避免覆盖恢复状态或疑似 Novora 数据，已阻止新装。')
    }
  }

  foreach ($serviceName in @('Novora', 'NovoraPostgreSQL')) {
    $service = Get-CimInstance Win32_Service -Filter "Name='$serviceName'" -ErrorAction Stop
    if (-not $service) { continue }
    $image = [regex]::Match([string]$service.PathName, '^\s*(?:"([^"]+)"|(\S+))')
    if (-not $image.Success) { throw "无法解析 Windows 服务 $serviceName 的启动路径。" }
    $registered = if ($image.Groups[1].Success) { $image.Groups[1].Value } else { $image.Groups[2].Value }
    $expected = if ($serviceName -eq 'Novora') { Join-Path $InstallRoot 'NovoraServiceHost.exe' } else { Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe' }
    if (-not (Test-SamePath $registered $expected)) {
      $findings.Add("Windows 服务 $serviceName 已注册到其它路径；未更改服务。")
    }
    if ($serviceName -eq 'NovoraPostgreSQL') {
      $dataArgument = [regex]::Match([string]$service.PathName, '(?i)(?:^|\s)-D\s+(?:"([^"]+)"|(\S+))')
      if (-not $dataArgument.Success) { throw '无法读取 NovoraPostgreSQL 服务的数据目录参数。' }
      $registeredData = if ($dataArgument.Groups[1].Success) { $dataArgument.Groups[1].Value } else { $dataArgument.Groups[2].Value }
      $expectedData = Join-Path $DataRoot 'postgres-data'
      if (-not (Test-SamePath $registeredData $expectedData)) {
        $findings.Add('Windows 服务 NovoraPostgreSQL 指向其它数据目录；未更改服务。')
      }
      $expectedAccount = 'NT AUTHORITY\NetworkService'
      if (-not [string]::Equals($service.ServiceAccount, $expectedAccount, [StringComparison]::OrdinalIgnoreCase)) {
        $findings.Add("Windows 服务 $serviceName 运行账户为 $($service.ServiceAccount)，预期为 $expectedAccount；未更改服务。")
      }
    }
    elseif ($serviceName -eq 'Novora') {
      $expectedAccount = 'NT AUTHORITY\LocalService'
      if (-not [string]::Equals($service.ServiceAccount, $expectedAccount, [StringComparison]::OrdinalIgnoreCase)) {
        $findings.Add("Windows 服务 $serviceName 运行账户为 $($service.ServiceAccount)，预期为 $expectedAccount；未更改服务。")
      }
    }
  }

  foreach ($port in @(3000, 55432)) {
    $listener = Get-CimInstance -Namespace 'ROOT/StandardCimv2' -ClassName MSFT_NetTCPConnection `
      -Filter "State=2 AND LocalPort=$port" -ErrorAction Stop | Select-Object -First 1
    if ($listener) { $findings.Add("端口 $port 已被进程 $($listener.OwningProcess) 占用。") }
  }

  if ($findings.Count -gt 0) {
    $lines = @("$(Get-Date -Format o) 首次安装预检阻断。") + @($findings | ForEach-Object { "- $_" })
    $log = Write-PreflightLog $lines
    [Console]::Error.WriteLine(($findings -join [Environment]::NewLine) + "`n诊断日志：$log")
    exit 1
  }

  exit 0
} catch {
  $details = "首次安装预检异常 [$($_.Exception.GetType().FullName)]：$($_.Exception.Message)"
  $lines = @("$(Get-Date -Format o) $details") + @($findings | ForEach-Object { "- $_" })
  try { $log = Write-PreflightLog $lines }
  catch { $log = '日志写入失败：' + $_.Exception.Message }
  [Console]::Error.WriteLine("$details`n诊断日志：$log")
  exit 1
}
