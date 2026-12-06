# Shared by elevated scripts. Progress contains labels only, never command output or credentials.

# build.ps1 replaces the value below with the repository package.json version when it stages
# the payload; an unstamped copy (the repository tree) means "version unknown".
$script:NovoraProductVersion = 'unreleased'
$script:NovoraPostgresVersion = ''
$script:NovoraHealthAttempt = 0
$script:NovoraHealthRemainingSeconds = 0
$script:NovoraLastHealthResponse = '尚未收到健康检查响应'
$script:NovoraHealthWatch = $null

function Get-NovoraProductVersion {
  param([string]$InstallRoot)
  # Mirrors UpdateEngine.ReadActive: an application update switches the active version
  # without touching the root package.json. Returns '' when no source is readable.
  foreach ($name in @('active-version.json', 'package.json')) {
    if (-not $InstallRoot) { break }
    $path = Join-Path $InstallRoot $name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    try {
      $payload = [IO.File]::ReadAllText($path) | ConvertFrom-Json
      $version = [string]$payload.version
      if ($version -match '^\d+\.\d+\.\d+$') { return $version }
    } catch { }
  }
  if ($script:NovoraProductVersion -match '^\d+\.\d+\.\d+$') { return $script:NovoraProductVersion }
  return ''
}

function Write-NovoraUtf8File {
  param([Parameter(Mandatory = $true)][string]$Path, [AllowNull()][object]$Content)
  # Windows PowerShell 5.1 writes a BOM for -Encoding UTF8; these files are read by the
  # application, PostgreSQL and the control center, so they must stay plain UTF-8.
  $text = if ($Content -is [array]) { ($Content -join "`r`n") } else { [string]$Content }
  [IO.File]::WriteAllText($Path, $text + "`r`n", (New-Object Text.UTF8Encoding($false)))
}

function Update-NovoraInstallJournal {
  param([Parameter(Mandatory=$true)][string]$DataRoot, [Parameter(Mandatory=$true)][string]$Phase,
    [string]$AttemptId, [string]$ProductVersion, [AllowNull()][Nullable[bool]]$ServiceWasRunning,
    [AllowNull()][Nullable[bool]]$DatabaseWasRunning, [AllowNull()][Nullable[bool]]$DatabaseProtected,
    [AllowNull()][Nullable[bool]]$SnapshotReady, [string]$LastError)
  $directory = Join-Path $DataRoot 'config'
  New-Item -ItemType Directory -Force -Path $directory | Out-Null
  $path = Join-Path $directory 'windows-install-state.json'
  $previous = $null
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    try { $previous = [IO.File]::ReadAllText($path) | ConvertFrom-Json }
    catch { throw '安装状态记录损坏，未覆盖现有记录。' }
  }
  if (-not $AttemptId -and $previous -and $previous.phase -notin @('completed','rolled-back')) { $AttemptId = [string]$previous.attemptId }
  if (-not $AttemptId) { $AttemptId = [Guid]::NewGuid().ToString('N') }
  if ($previous -and $previous.attemptId -and $previous.attemptId -ne $AttemptId -and $previous.phase -notin @('completed','rolled-back')) {
    throw '存在另一轮未完成的安装状态，拒绝覆盖其 journal。'
  }
  $value = [ordered]@{
    schemaVersion = 1
    attemptId = $AttemptId
    phase = $Phase
    updatedAt = (Get-Date).ToString('o')
    productVersion = if ($ProductVersion) { $ProductVersion } elseif ($previous) { $previous.productVersion } else { $script:NovoraProductVersion }
    serviceWasRunning = if ($null -ne $ServiceWasRunning) { [bool]$ServiceWasRunning } elseif ($previous) { $previous.serviceWasRunning } else { $null }
    databaseWasRunning = if ($null -ne $DatabaseWasRunning) { [bool]$DatabaseWasRunning } elseif ($previous) { $previous.databaseWasRunning } else { $null }
    databaseProtected = if ($null -ne $DatabaseProtected) { [bool]$DatabaseProtected } elseif ($previous) { $previous.databaseProtected } else { $false }
    snapshotReady = if ($null -ne $SnapshotReady) { [bool]$SnapshotReady } elseif ($previous) { $previous.snapshotReady } else { $false }
    lastError = if ($PSBoundParameters.ContainsKey('LastError')) { Protect-NovoraMessage $LastError } elseif ($previous) { $previous.lastError } else { '' }
  }
  Write-NovoraUtf8File -Path "$path.tmp" -Content ($value | ConvertTo-Json -Depth 4)
  Move-Item -LiteralPath "$path.tmp" -Destination $path -Force
  return $value
}

function Mark-NovoraInstallTimeout {
  param([Parameter(Mandatory=$true)][string]$DataRoot, [Parameter(Mandatory=$true)][string]$Reason)
  $attemptId = $null
  $path = Join-Path $DataRoot 'config\windows-install-state.json'
  if (Test-Path -LiteralPath $path -PathType Leaf) {
    try { $attemptId = [string](([IO.File]::ReadAllText($path) | ConvertFrom-Json).attemptId) } catch { }
  }
  try { Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'step-timeout' -AttemptId $attemptId -LastError $Reason | Out-Null; return $true }
  catch { return $false }
}

function Stop-NovoraProcessTree {
  param([Parameter(Mandatory=$true)][int]$ProcessId)
  if ($ProcessId -le 0) { return $true }
  $ids = @(Get-NovoraProcessTreeIds $ProcessId)
  if ($ids.Count -eq 0) { return $true }
  $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
  try {
    $killer = Start-Process -FilePath $taskkill -ArgumentList @('/PID', "$ProcessId", '/T', '/F') -WindowStyle Hidden -PassThru -Wait
    if ($killer) { $killer.Dispose() }
  } catch {
    try {
      $process = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
      if ($process) { $process.Kill() }
    } catch { }
  }
  return (Wait-NovoraProcessTreeExit -ProcessIds $ids -TimeoutSeconds 5)
}

function Stop-NovoraOwnedProcessTrees {
  param([Parameter(Mandatory=$true)][string]$InstallRoot)
  $prefix = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
  $ownedPaths = @(
    [IO.Path]::GetFullPath((Join-Path $InstallRoot 'NovoraServiceHost.exe')),
    [IO.Path]::GetFullPath((Join-Path $InstallRoot 'runtime\node.exe'))
  )
  $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ExecutablePath -and
      [IO.Path]::GetFullPath([string]$_.ExecutablePath).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -and
      $ownedPaths -contains [IO.Path]::GetFullPath([string]$_.ExecutablePath)
  })
  foreach ($process in $processes) {
    if (-not (Stop-NovoraProcessTree -ProcessId ([int]$process.ProcessId))) {
      throw "无法结束当前安装目录中的受管进程 $($process.Name)（PID $($process.ProcessId)）。"
    }
  }
  return $processes.Count
}

function Get-NovoraProcessTreeIds {
  param([Parameter(Mandatory=$true)][int]$RootProcessId)
  if ($RootProcessId -le 0) { return @() }
  try {
    $processes = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    $children = @{}
    foreach ($process in $processes) {
      $parent = [int]$process.ParentProcessId
      if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object 'System.Collections.Generic.List[int]' }
      $children[$parent].Add([int]$process.ProcessId)
    }
    $result = New-Object 'System.Collections.Generic.List[int]'
    $pending = New-Object 'System.Collections.Generic.Queue[int]'
    $result.Add($RootProcessId); $pending.Enqueue($RootProcessId)
    while ($pending.Count -gt 0) {
      $parent = $pending.Dequeue()
      if (-not $children.ContainsKey($parent)) { continue }
      foreach ($child in $children[$parent]) {
        if (-not $result.Contains($child)) { $result.Add($child); $pending.Enqueue($child) }
      }
    }
    return $result.ToArray()
  } catch { return @($RootProcessId) }
}

function Wait-NovoraProcessTreeExit {
  param([Parameter(Mandatory=$true)][int[]]$ProcessIds, [ValidateRange(1,60)][int]$TimeoutSeconds = 5)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  do {
    $alive = @($ProcessIds | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($alive.Count -eq 0) { return $true }
    Start-Sleep -Milliseconds 100
  } while ((Get-Date) -lt $deadline)
  return $false
}

function Protect-NovoraMessage([string]$Message) {
  $Message = [regex]::Replace($Message, '(?i)postgres(?:ql)?://[^\s]+', '[数据库连接已隐藏]')
  return [regex]::Replace($Message, '(?i)(?:[A-Z_]*PASSWORD)\s*=\s*[^\s]+', '[凭据已隐藏]')
}

function Write-NovoraProgress {
  param([string]$Stage, [string]$Item, [string]$Status = 'running', [int]$Current = 0,
    $Total = $null, [int]$ElapsedSeconds = 0, [int]$TimeoutSeconds = 0, [string]$Message = '',
    [Int64]$BytesCurrent = 0, [Int64]$BytesTotal = 0, [int]$FilesCurrent = 0, [int]$FilesTotal = 0,
    [int]$HealthAttempt = 0, [int]$HealthRemainingSeconds = 0, [string]$LastResponse = '')
  $script:NovoraStage = $Stage
  $script:NovoraItem = $Item
  if ($HealthAttempt -gt 0) { $script:NovoraHealthAttempt = $HealthAttempt }
  if ($LastResponse) { $script:NovoraLastHealthResponse = Protect-NovoraMessage $LastResponse }
  $Message = Protect-NovoraMessage $Message
  $event = [ordered]@{ stage = $Stage; item = $Item; status = $Status; current = $Current; total = $Total;
    bytesCurrent = $BytesCurrent; bytesTotal = $BytesTotal; filesCurrent = $FilesCurrent; filesTotal = $FilesTotal;
    elapsedSeconds = $ElapsedSeconds; healthAttempt = $script:NovoraHealthAttempt;
    healthRemainingSeconds = if ($HealthRemainingSeconds -gt 0) { $HealthRemainingSeconds } elseif ($Stage -eq 'health' -and $script:NovoraHealthWatch) { [Math]::Max(0, $script:NovoraHealthRemainingSeconds - [int]$script:NovoraHealthWatch.Elapsed.TotalSeconds) } else { $script:NovoraHealthRemainingSeconds };
    lastResponse = $script:NovoraLastHealthResponse;
    timeoutSeconds = $TimeoutSeconds; message = $Message }
  $json = $event | ConvertTo-Json -Compress
  Write-Host "NOVORA_PROGRESS:$json"
  if ($env:NOVORA_PROGRESS_FILE) {
    $temporary = "$($env:NOVORA_PROGRESS_FILE).tmp"
    try {
      [IO.File]::WriteAllText($temporary, $json, (New-Object Text.UTF8Encoding($false)))
      Move-Item -LiteralPath $temporary -Destination $env:NOVORA_PROGRESS_FILE -Force
    } catch { Write-Verbose '无法更新进度文件；操作仍会记录最终结果。' }
  }
}

function Assert-NovoraServicePath {
  param([string]$Name, [string]$Executable, [string]$DataDirectory)
  $registration = Get-CimInstance Win32_Service -Filter "Name='$Name'" -ErrorAction Stop
  if (-not $registration) { return }
  $path = [regex]::Match($registration.PathName, '^\s*(?:"([^"]+)"|(\S+))')
  $registered = if ($path.Groups[1].Success) { $path.Groups[1].Value } else { $path.Groups[2].Value }
  if (-not [IO.Path]::GetFullPath($registered).Equals([IO.Path]::GetFullPath($Executable), [StringComparison]::OrdinalIgnoreCase)) {
    throw "$Name 指向其它安装目录，未修改该服务。"
  }
  if ($DataDirectory) {
    $data = [regex]::Match($registration.PathName, '(?i)(?:^|\s)-D\s+(?:"([^"]+)"|(\S+))')
    $registeredData = if ($data.Groups[1].Success) { $data.Groups[1].Value } else { $data.Groups[2].Value }
    if (-not $data.Success -or -not [IO.Path]::GetFullPath($registeredData).Equals([IO.Path]::GetFullPath($DataDirectory), [StringComparison]::OrdinalIgnoreCase)) {
      throw "$Name 指向其它数据库目录，未修改该服务。"
    }
  }
}

function Assert-NovoraUpdateReady {
  param([string]$InstallRoot)
    $statePath = Join-Path $InstallRoot 'updater\state.json'
    if (Test-Path -LiteralPath $statePath) {
      $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
      if ($state.phase -in @('stopping','migrating','switching','verifying','rolling-back','repair-required')) {
        throw '上次软件更新尚未完成，请先到 Windows 设置中的软件更新区域执行恢复，再重试此操作。'
      }
    }
}

function Assert-NovoraFullInstall {
  param([string]$InstallRoot, [string]$TargetVersion)
  if (-not $TargetVersion) {
    # The installer must compare against its own stamped version, never against the
    # version already on the machine: the pre-copy check is what blocks a downgrade.
    $TargetVersion = Get-NovoraProductVersion
    if (-not $TargetVersion) { throw '此安装包未注入产品版本，无法执行安装版本检查。请使用 build.ps1 生成的完整安装包重试，未覆盖文件。' }
  }
  $activePath = Join-Path $InstallRoot 'active-version.json'
  if (Test-Path -LiteralPath $activePath) {
    $active = [IO.File]::ReadAllText($activePath) | ConvertFrom-Json
    if ($active.version -notmatch '^\d+\.\d+\.\d+$' -or $active.directory -notin @('.', ('versions/' + $active.version))) { throw '活动版本指针无效，未覆盖文件。' }
    if ([Version]$active.version -gt [Version]$TargetVersion) { throw '活动应用版本高于此完整安装包，禁止降级。未覆盖文件。' }
  }
  $packagePath = Join-Path $InstallRoot 'package.json'
  if (Test-Path -LiteralPath $packagePath) {
    $package = [IO.File]::ReadAllText($packagePath) | ConvertFrom-Json
    if (-not $package.version -or $package.version -notmatch '^\d+\.\d+\.\d+$') { throw '无法识别已有安装版本，未覆盖文件。' }
    if ([Version]$package.version -gt [Version]$TargetVersion) { throw '现有应用版本高于此完整安装包，禁止降级。未覆盖文件。' }
  }
}

function Enter-NovoraMaintenance {
  param([string]$InstallRoot, [string]$DataRoot = "$env:ProgramData\Novora", [switch]$AllowInstallRecovery)
  $mutex = New-Object Threading.Mutex($false, 'Global\Novora.DatabaseMaintenance')
  $locked = $false
  try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw '另一个安装、初始化、备份、恢复或更新操作正在执行，请稍后重试。' }
    Assert-NovoraUpdateReady $InstallRoot
    if (-not $AllowInstallRecovery) { Assert-NovoraInstallRecoveryReady $DataRoot }
    return $mutex
  } catch {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    throw
  }
}

function Assert-NovoraInstallRecoveryReady {
  param([string]$DataRoot = "$env:ProgramData\Novora")
  $statePath = Join-Path $DataRoot 'config\windows-install-recovery.json'
  if (Test-Path -LiteralPath $statePath -PathType Leaf) {
    throw '上次完整安装尚未完成，请先使用匹配的 restore-install-services.ps1 恢复或完成清理，再重试。'
  }
}

function ConvertTo-NovoraNativeArgument([string]$Value) {
  # CommandLineToArgvW quoting, including quotes and trailing backslashes.
  return '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"'
}

function Start-NovoraShellShortcut([string]$ShortcutPath) {
  # These scripts run elevated, but a long-lived UI must not inherit that token: the desktop
  # shell runs with the interactive user's standard token, so hand the launch over to it.
  $session = (Get-Process -Id $PID).SessionId
  if (-not (Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $session })) { return $false }
  Start-Process -FilePath "$env:SystemRoot\explorer.exe" -ArgumentList (ConvertTo-NovoraNativeArgument $ShortcutPath) | Out-Null
  return $true
}

function Start-NovoraUserInterface {
  param([Parameter(Mandatory = $true)][string]$Target, [string]$Arguments = '', [Parameter(Mandatory = $true)][string]$WorkingDirectory)
  # explorer resolves a shortcut but ignores arguments appended after the target path, so the
  # handoff carries them in a fixed per-entry-point shortcut under the user's temp directory.
  $tag = ($Arguments -replace '[^A-Za-z0-9._-]', '') -replace '^-+', ''
  if (-not $tag) { $tag = 'launch' }
  $shortcutPath = Join-Path ([IO.Path]::GetTempPath()) ("Novora-$tag.lnk")
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($shortcutPath)
  $shortcut.TargetPath = $Target
  $shortcut.Arguments = $Arguments
  $shortcut.WorkingDirectory = $WorkingDirectory
  $shortcut.Save()
  [Runtime.InteropServices.Marshal]::ReleaseComObject($shortcut) | Out-Null
  [Runtime.InteropServices.Marshal]::ReleaseComObject($shell) | Out-Null
  return Start-NovoraShellShortcut $shortcutPath
}

function Read-NovoraNativeOutput {
  param([Parameter(Mandatory = $true)][string]$Path)
  $bytes = [IO.File]::ReadAllBytes($Path)
  if ($bytes.Length -eq 0) { return '' }
  if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
    return [Text.Encoding]::UTF8.GetString($bytes, 3, $bytes.Length - 3)
  }
  if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) {
    return [Text.Encoding]::Unicode.GetString($bytes, 2, $bytes.Length - 2)
  }
  if ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) {
    return [Text.Encoding]::BigEndianUnicode.GetString($bytes, 2, $bytes.Length - 2)
  }
  # BOM-less UTF-16: alternating NUL bytes are the reliable signal.
  if ($bytes.Length -ge 4 -and $bytes[1] -eq 0 -and $bytes[3] -eq 0 -and $bytes[0] -ne 0) {
    return [Text.Encoding]::Unicode.GetString($bytes)
  }
  if ($bytes.Length -ge 4 -and $bytes[0] -eq 0 -and $bytes[2] -eq 0 -and $bytes[1] -ne 0) {
    return [Text.Encoding]::BigEndianUnicode.GetString($bytes)
  }
  try {
    return [Text.UTF8Encoding]::new($false, $true).GetString($bytes)
  } catch [System.Text.DecoderFallbackException] {
    # Native Windows tools (initdb, psql, pg_dump, sc) write the console code page,
    # e.g. CP936 on zh-CN. UTF-8 tools decode above; everything else falls back here.
    $codePage = [Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage
    try { return [Text.Encoding]::GetEncoding($codePage).GetString($bytes) }
    catch { return [Text.Encoding]::GetEncoding(0).GetString($bytes) }
  }
}

function Invoke-NovoraNative {
  param([string]$FilePath, [string[]]$Arguments, [ValidateRange(1,3600)][int]$TimeoutSeconds = 60)
  $directory = Join-Path ([IO.Path]::GetTempPath()) ('novora-command-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $directory | Out-Null
  $stdout = Join-Path $directory 'stdout.log'
  $stderr = Join-Path $directory 'stderr.log'
  $child = $null
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $progressFile = $null
  $fileArgumentIndex = [Array]::IndexOf($Arguments, '--file')
  if ($fileArgumentIndex -ge 0 -and $fileArgumentIndex + 1 -lt $Arguments.Count) { $progressFile = $Arguments[$fileArgumentIndex + 1] }
  try {
    $parameters = @{ FilePath = $FilePath; PassThru = $true; WindowStyle = 'Hidden'; RedirectStandardOutput = $stdout; RedirectStandardError = $stderr; ErrorAction = 'Stop' }
    if ($Arguments.Count -gt 0) { $parameters.ArgumentList = ($Arguments | ForEach-Object { ConvertTo-NovoraNativeArgument $_ }) -join ' ' }
    # File redirection avoids waiting forever on a pipe inherited by PostgreSQL.
    $child = Start-Process @parameters
    # Retain the process handle before short-lived commands can exit (PS 5.1).
    $processHandle = $child.Handle
    while (-not $child.WaitForExit(500)) {
      if ($watch.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
        # Only terminate this invocation, never unrelated PostgreSQL processes.
        if (-not (Stop-NovoraProcessTree -ProcessId $child.Id)) { throw "命令 $([IO.Path]::GetFileName($FilePath)) 的整棵进程树未退出，维护锁保持占用。" }
        throw "命令 $([IO.Path]::GetFileName($FilePath)) 超过 $TimeoutSeconds 秒，已停止等待；请查看初始化日志和数据库日志。已有数据已保留。"
      }
      if ($progressFile) {
        $bytes = if (Test-Path -LiteralPath $progressFile -PathType Leaf) { (Get-Item -LiteralPath $progressFile).Length } else { 0 }
        Write-NovoraProgress -Stage $script:NovoraStage -Item $script:NovoraItem -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds $TimeoutSeconds -BytesCurrent $bytes
      }
    }
    $child.Refresh()
    $output = Read-NovoraNativeOutput $stdout
    $errorOutput = Read-NovoraNativeOutput $stderr
    return @{ ExitCode = $child.ExitCode; Output = ($output + $errorOutput).TrimEnd() }
  } finally {
    if ($child) { $child.Dispose() }
    foreach ($path in @($stdout, $stderr)) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $directory -ErrorAction SilentlyContinue
  }
}

function Request-NovoraService {
  param([string]$Name, [ValidateSet('start','stop')][string]$Action)
  # sc requests the transition without PowerShell's unbounded pending-state wait.
  $result = Invoke-NovoraNative "$env:SystemRoot\System32\sc.exe" @($Action, $Name)
  $alreadyInState = ($Action -eq 'start' -and $result.ExitCode -eq 1056) -or ($Action -eq 'stop' -and $result.ExitCode -eq 1062)
  if ($result.ExitCode -ne 0 -and -not $alreadyInState) { throw "$Name 无法执行 $Action（Windows 错误 $($result.ExitCode)）。请查看系统服务事件及 Novora 日志。" }
}

function Invoke-NovoraPowerShellScript {
  param([Parameter(Mandatory=$true)][string]$FilePath, [string[]]$ScriptArguments = @(), [ValidateRange(60,7200)][int]$TimeoutSeconds = 1200)
  # Use the same CommandLineToArgvW quoting as native tools. Manual double quotes
  # break paths containing quotes, trailing backslashes, or other shell-looking text.
  $commandLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (ConvertTo-NovoraNativeArgument $FilePath)
  foreach ($argument in $ScriptArguments) { $commandLine += ' ' + (ConvertTo-NovoraNativeArgument $argument) }
  $start = New-Object Diagnostics.ProcessStartInfo
  $start.FileName = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
  $start.Arguments = $commandLine
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $child = [Diagnostics.Process]::Start($start)
  if (-not $child) { throw "无法启动脚本：$FilePath" }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  try {
    while (-not $child.WaitForExit(1000)) {
      if ($watch.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
        if (-not (Stop-NovoraProcessTree -ProcessId $child.Id)) { throw "脚本 $FilePath 的整棵进程树未退出，维护锁保持占用。" }
        throw "脚本超过 $TimeoutSeconds 秒仍未完成，已停止等待：$FilePath"
      }
      if ($script:NovoraItem) {
        Write-NovoraProgress -Stage $script:NovoraStage -Item $script:NovoraItem -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds $TimeoutSeconds
      }
    }
    if ($child.ExitCode -ne 0) {
      $detail = ''
      if ($env:NOVORA_PROGRESS_FILE -and (Test-Path -LiteralPath $env:NOVORA_PROGRESS_FILE)) {
        try {
          $snapshotFile = Get-Item -LiteralPath $env:NOVORA_PROGRESS_FILE
          if ($snapshotFile.Length -le 16384) {
            $snapshot = [IO.File]::ReadAllText($snapshotFile.FullName) | ConvertFrom-Json
            if ($snapshot.status -eq 'failed' -and $snapshot.message) { $detail = ': ' + (Protect-NovoraMessage ([string]$snapshot.message)) }
          }
        } catch { }
      }
      throw "脚本执行失败（退出码 $($child.ExitCode)）：$FilePath$detail"
    }
  } finally { $child.Dispose() }
}

function Invoke-NovoraPreInstallBackup {
  param([Parameter(Mandatory=$true)][string]$InstallRoot, [Parameter(Mandatory=$true)][string]$DataRoot)
  $cluster = Join-Path $DataRoot 'postgres-data'
  if (-not (Test-Path -LiteralPath (Join-Path $cluster 'PG_VERSION') -PathType Leaf)) { return }
  $backupScript = Join-Path $PSScriptRoot 'backup.ps1'
  if (-not (Test-Path -LiteralPath $backupScript -PathType Leaf)) { $backupScript = Join-Path $InstallRoot 'backup.ps1' }
  foreach ($required in @((Join-Path $DataRoot 'config\.env'), (Join-Path $DataRoot 'config\.db-password'), $backupScript)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "已有数据库但缺少安装前保护备份所需文件：$required；未覆盖文件。" }
  }
  Write-NovoraProgress -Stage protection -Item '创建完整安装前数据库保护备份'
  $service = Get-Service -Name NovoraPostgreSQL -ErrorAction Stop
  if ($service.Status -notin @('Running', 'Stopped')) { throw 'PostgreSQL 正在切换状态，请稍后重试安装。' }
  $startedByUs = $service.Status -eq 'Stopped'
  try {
    if ($startedByUs) {
      # Compatibility with the old executable is required before temporarily starting it.
      $targetVersion = $script:NovoraPostgresVersion
      try { $script:NovoraPostgresVersion = ''; Assert-NovoraPostgresMajor $InstallRoot $DataRoot }
      finally { $script:NovoraPostgresVersion = $targetVersion }
      Request-NovoraService NovoraPostgreSQL start
      Wait-NovoraService NovoraPostgreSQL Running protection '等待 PostgreSQL 创建保护备份' 45
    }
    Invoke-NovoraPowerShellScript -FilePath $backupScript -ScriptArguments @(
      '-InstallRoot', $InstallRoot, '-DataRoot', $DataRoot, '-BackupRoot', (Join-Path $DataRoot 'backups'),
      '-Keep', '365', '-LockAlreadyHeld', '-Protection') -TimeoutSeconds 2200
  } finally {
    if ($startedByUs) {
      Request-NovoraService NovoraPostgreSQL stop
      Wait-NovoraService NovoraPostgreSQL Stopped protection '恢复 PostgreSQL 原停止状态' 45
    }
  }
}

function Assert-NovoraPostgresMajor {
  param([Parameter(Mandatory=$true)][string]$InstallRoot, [Parameter(Mandatory=$true)][string]$DataRoot)
  $pgVersionPath = Join-Path $DataRoot 'postgres-data\PG_VERSION'
  if (-not (Test-Path -LiteralPath $pgVersionPath -PathType Leaf)) { return }
  $dataMajor = ([IO.File]::ReadAllText($pgVersionPath)).Trim()
  if ($dataMajor -notmatch '^\d+$') { throw "无法识别 PostgreSQL 数据目录主版本：$dataMajor；数据已保留。" }
  $targetVersion = $script:NovoraPostgresVersion
  if ($targetVersion -notmatch '^(\d+)\.\d+(?:\.\d+)?$') {
    $postgres = Join-Path $InstallRoot 'postgres\bin\postgres.exe'
    if (-not (Test-Path -LiteralPath $postgres -PathType Leaf)) { throw "缺少 PostgreSQL 主程序，无法确认数据目录兼容性；数据已保留。" }
    $version = Invoke-NovoraNative $postgres @('--version')
    if ($version.ExitCode -ne 0) { throw '无法读取随包 PostgreSQL 主版本；数据已保留。' }
    $targetMajor = Get-NovoraPostgresMajorFromVersionOutput $version.Output
    if (-not $targetMajor) { throw '无法读取随包 PostgreSQL 主版本；数据已保留。' }
  } else { $targetMajor = $Matches[1] }
  if ($targetMajor -ne $dataMajor) { throw "PostgreSQL 主版本不兼容：数据目录为 $dataMajor，安装包为 $targetMajor。请先执行数据库迁移或恢复备份；旧数据已保留。" }
}

function Get-NovoraPostgresMajorFromVersionOutput([string]$Output) {
  if ($Output -match '(?i)PostgreSQL\)?\s+(\d+)') { return $Matches[1] }
  return ''
}

function Wait-NovoraService {
  param([string]$Name, [string]$State, [string]$Stage, [string]$Item, [int]$TimeoutSeconds = 45)
  $watch = [Diagnostics.Stopwatch]::StartNew()
  do {
    Write-NovoraProgress -Stage $Stage -Item $Item -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds $TimeoutSeconds
    $service = Get-Service -Name $Name -ErrorAction Stop
    if ($service.Status.ToString() -eq $State) { return }
    Start-Sleep -Milliseconds 500
  } while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds)
  throw "$Name 未能在 $TimeoutSeconds 秒内进入 $State 状态。"
}

function Wait-NovoraHealth {
  param([int]$Port, [int]$TimeoutSeconds = 90)
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $script:NovoraHealthWatch = $watch
  $script:NovoraHealthRemainingSeconds = $TimeoutSeconds
  $attempt = 0
  $lastResponse = '尚未收到健康检查响应'
  do {
    $attempt++
    $remainingOverall = [Math]::Max(0, $TimeoutSeconds - [int]$watch.Elapsed.TotalSeconds)
    Write-NovoraProgress -Stage 'health' -Item '等待 Novora HTTP 健康检查' -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds $TimeoutSeconds -HealthAttempt $attempt -HealthRemainingSeconds $remainingOverall -LastResponse $lastResponse
    try {
      $remaining = [Math]::Max(1, [Math]::Min(3, [Math]::Ceiling($TimeoutSeconds - $watch.Elapsed.TotalSeconds)))
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec $remaining
      if ($health.ok -eq $true) { $lastResponse = 'HTTP 健康检查通过'; Write-NovoraProgress -Stage 'health' -Item 'Novora HTTP 健康检查通过' -Status succeeded -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds $TimeoutSeconds -HealthAttempt $attempt -HealthRemainingSeconds $remainingOverall -LastResponse $lastResponse; return }
      $lastResponse = '服务已响应，但健康状态未通过'
    } catch { $lastResponse = '尚无有效响应：' + $_.Exception.GetType().Name }
    Start-Sleep -Milliseconds 500
  } while ($watch.Elapsed.TotalSeconds -lt $TimeoutSeconds)
  throw "Novora HTTP 健康检查未能在 $TimeoutSeconds 秒内通过（尝试 $attempt 次；最后响应：$lastResponse），请查看业务服务日志。"
}


function Get-NovoraDatabaseSettings {
  param([string]$InstallRoot, [string]$DataRoot)
  $envPath = Join-Path $DataRoot 'config\.env'
  $passwordPath = Join-Path $DataRoot 'config\.db-password'
  $psql = Join-Path $InstallRoot 'postgres\bin\psql.exe'
  foreach ($required in @($envPath, $passwordPath, $psql)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "缺少初始化数据库所需文件：$required" }
  }
  $lines = @([IO.File]::ReadAllLines($envPath) | Where-Object { $_ -match '^\s*DATABASE_URL\s*=' })
  if ($lines.Count -ne 1) { throw '数据库连接配置缺失或重复，尚未启动服务。' }
  $value = ($lines[0] -split '=', 2)[1].Trim().Trim('"', "'")
  $uri = $null
  if (-not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$uri) -or
      $uri.Scheme -notin @('postgres', 'postgresql') -or
      $uri.Host -notin @('127.0.0.1', 'localhost') -or
      $uri.Port -lt 1 -or $uri.Port -gt 65535 -or $uri.Port -eq 5432 -or
      $uri.AbsolutePath -cne '/novora' -or $uri.Query -or $uri.Fragment) {
    throw '初始化只管理本机 Novora 独立数据库（非 5432）；连接配置不匹配，尚未启动服务。'
  }
  $credentials = $uri.UserInfo -split ':', 2
  $password = [IO.File]::ReadAllText($passwordPath).Trim()
  if ($credentials.Count -ne 2 -or [Uri]::UnescapeDataString($credentials[0]) -cne 'novora' -or
      [string]::IsNullOrWhiteSpace($password) -or [Uri]::UnescapeDataString($credentials[1]) -cne $password) {
    throw '数据库角色或密码文件与连接配置不匹配，尚未启动服务。'
  }
  return @{ Port = $uri.Port; Password = $password; Psql = $psql; DataDirectory = (Join-Path $DataRoot 'postgres-data') }
}

function Assert-NovoraBackupDatabase {
  param([string]$InstallRoot, [string]$DataRoot, [string]$BackupRoot)
  $database = Get-NovoraDatabaseSettings $InstallRoot $DataRoot
  Assert-NovoraServicePath Novora (Join-Path $InstallRoot 'NovoraServiceHost.exe')
  Assert-NovoraServicePath NovoraPostgreSQL (Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe') $database.DataDirectory
  $previousPassword = $env:PGPASSWORD
  $previousTimeout = $env:PGCONNECT_TIMEOUT
  try {
    $env:PGPASSWORD = $database.Password
    $env:PGCONNECT_TIMEOUT = '3'
    $identity = Invoke-NovoraNative $database.Psql @('-X', '-w', '-h', '127.0.0.1', '-p', "$($database.Port)", '-U', 'novora', '-d', 'novora', '-tAc', "SELECT current_user || '|' || inet_server_port() || '|' || current_setting('data_directory') || '|' || pg_database_size(current_database())") -TimeoutSeconds 15
    if ($identity.ExitCode -ne 0) { throw '无法连接 Novora 数据库进行备份身份检查，请确认数据库服务正在运行。' }
    $actual = $identity.Output.Trim() -split '\|', 4
    if ($actual.Count -ne 4 -or $actual[0] -cne 'novora' -or $actual[1] -ne "$($database.Port)" -or
        -not [IO.Path]::GetFullPath($actual[2]).TrimEnd('\').Equals([IO.Path]::GetFullPath($database.DataDirectory).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
      throw '实际数据库身份或数据目录不匹配，未执行备份或恢复。'
    }
    $drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($BackupRoot)))
    if ($drive.AvailableFreeSpace -lt ([long]$actual[3] * 1.2 + 64MB)) { throw '备份盘剩余空间不足，未执行备份或恢复。' }
  } finally { $env:PGPASSWORD = $previousPassword; $env:PGCONNECT_TIMEOUT = $previousTimeout }
  return $database
}

function Start-NovoraInitializedServices {
  param([string]$InstallRoot, [string]$DataRoot, [int]$Port)
  # The caller holds the maintenance lock throughout settings and verification.
  Write-NovoraProgress -Stage database -Item '检查独立数据库连接配置'
  $database = Get-NovoraDatabaseSettings $InstallRoot $DataRoot
  Assert-NovoraServicePath Novora (Join-Path $InstallRoot 'NovoraServiceHost.exe')
  Assert-NovoraServicePath NovoraPostgreSQL (Join-Path $InstallRoot 'postgres\bin\pg_ctl.exe') $database.DataDirectory
  $previousPassword = $env:PGPASSWORD
  $previousTimeout = $env:PGCONNECT_TIMEOUT
  $previousOptions = $env:PGOPTIONS
  try {
    $env:PGPASSWORD = $database.Password
    $env:PGCONNECT_TIMEOUT = '2'
    $env:PGOPTIONS = '-c statement_timeout=30000 -c lock_timeout=10000'
    Write-NovoraProgress -Stage database -Item '通过 Windows 服务账户启动 PostgreSQL'
    $service = Get-Service -Name NovoraPostgreSQL -ErrorAction Stop
    if ($service.Status -eq 'StopPending') { Wait-NovoraService NovoraPostgreSQL Stopped database '等待 PostgreSQL 停止完成' 45; $service = Get-Service -Name NovoraPostgreSQL -ErrorAction Stop }
    if ($service.Status -ne 'Running' -and $service.Status -ne 'StartPending') { Request-NovoraService NovoraPostgreSQL start }
    Wait-NovoraService NovoraPostgreSQL Running database '等待 PostgreSQL 服务启动' 45
    $common = @('-X', '-w', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', "$($database.Port)", '-U', 'novora')
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
      Write-NovoraProgress -Stage database -Item '等待 PostgreSQL 接受实际 SQL 连接' -ElapsedSeconds ([int]$watch.Elapsed.TotalSeconds) -TimeoutSeconds 30
      $probe = Invoke-NovoraNative $database.Psql ($common + @('-d', 'postgres', '-tAc', 'SELECT 1'))
      if ($probe.ExitCode -eq 0 -and $probe.Output.Trim() -eq '1') { break }
      Start-Sleep -Milliseconds 500
    } while ($watch.Elapsed.TotalSeconds -lt 30)
    if ($probe.ExitCode -ne 0 -or $probe.Output.Trim() -ne '1') {
      $detail = Protect-NovoraMessage ($probe.Output.Replace($database.Password, '[凭据已隐藏]'))
      throw "PostgreSQL 在 30 秒内未接受 SQL 连接（退出码 $($probe.ExitCode)）：$detail"
    }
    Write-NovoraProgress -Stage database -Item '校验实际数据库端口、角色和数据目录'
    $identity = Invoke-NovoraNative $database.Psql ($common + @('-d', 'postgres', '-tAc', "SELECT current_user || '|' || inet_server_port() || '|' || current_setting('data_directory')"))
    if ($identity.ExitCode -ne 0) {
      $detail = Protect-NovoraMessage ($identity.Output.Replace($database.Password, '[凭据已隐藏]'))
      throw "数据库身份检查失败（退出码 $($identity.ExitCode)）：$detail"
    }
    $actual = $identity.Output.Trim() -split '\|', 3
    if ($actual.Count -ne 3 -or $actual[0] -cne 'novora' -or $actual[1] -ne "$($database.Port)" -or
        -not [IO.Path]::GetFullPath($actual[2]).TrimEnd('\').Equals([IO.Path]::GetFullPath($database.DataDirectory).TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
      throw '实际连接的数据库角色、端口或数据目录与 Novora 注册信息不一致，未创建数据库或启动业务。'
    }
    Write-NovoraProgress -Stage database -Item '检查并准备 Novora 数据库'
    $exists = Invoke-NovoraNative $database.Psql ($common + @('-d', 'postgres', '-tAc', "SELECT 1 FROM pg_database WHERE datname = 'novora'"))
    if ($exists.ExitCode -ne 0) {
      $detail = Protect-NovoraMessage ($exists.Output.Replace($database.Password, '[凭据已隐藏]'))
      throw "数据库检查失败（退出码 $($exists.ExitCode)）：$detail"
    }
    if ($exists.Output.Trim() -ne '1') {
      $created = Invoke-NovoraNative $database.Psql ($common + @('-d', 'postgres', '-c', 'CREATE DATABASE novora'))
      if ($created.ExitCode -ne 0) {
        $detail = Protect-NovoraMessage ($created.Output.Replace($database.Password, '[凭据已隐藏]'))
        throw "创建 Novora 数据库失败（退出码 $($created.ExitCode)）：$detail"
      }
    }
    $verified = Invoke-NovoraNative $database.Psql ($common + @('-d', 'novora', '-tAc', 'SELECT 1'))
    if ($verified.ExitCode -ne 0 -or $verified.Output.Trim() -ne '1') {
      $detail = Protect-NovoraMessage ($verified.Output.Replace($database.Password, '[凭据已隐藏]'))
      throw "Novora 数据库连接验证失败（退出码 $($verified.ExitCode)）：$detail"
    }
  } finally {
    $env:PGPASSWORD = $previousPassword
    $env:PGCONNECT_TIMEOUT = $previousTimeout
    $env:PGOPTIONS = $previousOptions
  }
  Write-NovoraProgress -Stage service -Item '启动 Novora 业务服务'
  $service = Get-Service -Name Novora -ErrorAction Stop
  if ($service.Status -eq 'StopPending') { Wait-NovoraService Novora Stopped service '等待业务服务停止完成' 45; $service = Get-Service -Name Novora -ErrorAction Stop }
  if ($service.Status -ne 'Running' -and $service.Status -ne 'StartPending') { Request-NovoraService Novora start }
  Wait-NovoraService Novora Running service '等待 Novora 业务服务运行' 45
  Wait-NovoraHealth -Port $Port -TimeoutSeconds 90
}
