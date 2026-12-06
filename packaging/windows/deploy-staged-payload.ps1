[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$InstallRoot,
  [Parameter(Mandatory=$true)][string]$StagingRoot,
  [Parameter(Mandatory=$true)][string]$DataRoot
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'operation-progress.ps1')
. (Join-Path $PSScriptRoot 'install-recovery.ps1')

function Get-NovoraExistingPayloadBytes($File) {
  if ($null -eq $File) { return 0L }
  $nonReusableAllocation = [IO.FileAttributes]::Compressed -bor [IO.FileAttributes]::SparseFile
  if (($File.Attributes -band $nonReusableAllocation) -ne 0) { return 0L }
  return [Int64]$File.Length
}

function Get-NovoraDeploymentSpaceRequirement([object[]]$Entries) {
  $cumulativeNetGrowth = 0L
  $peakRequiredBytes = 0L
  foreach ($entry in $Entries) {
    # The current destination still exists while its same-directory partial copy is written.
    $requiredForCopy = $cumulativeNetGrowth + [Int64]$entry.Bytes
    if ($requiredForCopy -gt $peakRequiredBytes) { $peakRequiredBytes = $requiredForCopy }
    $cumulativeNetGrowth += [Int64]$entry.Bytes - [Int64]$entry.ExistingBytes
  }
  if ($cumulativeNetGrowth -gt $peakRequiredBytes) { $peakRequiredBytes = $cumulativeNetGrowth }
  return [Int64][Math]::Max(0L, $peakRequiredBytes)
}

$install = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\')
$stage = [IO.Path]::GetFullPath($StagingRoot).TrimEnd('\')
$stagePrefix = $stage + '\'
$manifestPath = Join-Path $stage 'payload-files.json'
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw '暂存 payload 缺少文件清单，未部署程序文件。' }
$names = [string[]]([IO.File]::ReadAllText($manifestPath) | ConvertFrom-Json)
if ($names.Count -eq 0 -or 'payload-files.json' -notin $names) { throw '暂存 payload 文件清单无效，未部署程序文件。' }
$seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
$entries = New-Object 'System.Collections.Generic.List[object]'
foreach ($name in $names) {
  if (-not $seen.Add([string]$name)) { throw '暂存 payload 文件清单包含重复路径，未部署程序文件。' }
  $source = Resolve-NovoraPayloadFile $stage ([string]$name)
  if (-not $source.StartsWith($stagePrefix, [StringComparison]::OrdinalIgnoreCase) -or
      -not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "暂存 payload 文件缺失或越界：$name；未部署程序文件。" }
  $destination = Resolve-NovoraPayloadFile $install ([string]$name)
  $parent = Split-Path -Parent $destination
  if (Test-Path -LiteralPath $parent -PathType Leaf) { throw "程序文件目标父路径已是文件：$name；未部署程序文件。" }
  $existing = if (Test-Path -LiteralPath $destination -PathType Leaf) { Get-Item -LiteralPath $destination } else { $null }
  $entries.Add([pscustomobject]@{
    Name = [string]$name
    Source = $source
    Destination = $destination
    Bytes = [Int64](Get-Item -LiteralPath $source).Length
    ExistingBytes = [Int64](Get-NovoraExistingPayloadBytes $existing)
  })
}

# Account for already committed net growth and the next same-directory partial file.
# Keep a fixed reserve for allocation rounding, filesystem metadata, and small races.
$requiredBytes = (Get-NovoraDeploymentSpaceRequirement $entries.ToArray()) + 64MB
$drive = New-Object IO.DriveInfo([IO.Path]::GetPathRoot($install))
if ($drive.AvailableFreeSpace -lt $requiredBytes) { throw "程序部署所需磁盘空间不足（至少需要 $requiredBytes 字节）；未部署程序文件。" }

$journalPath = Join-Path $DataRoot 'config\windows-install-state.json'
if (-not (Test-Path -LiteralPath $journalPath -PathType Leaf)) { throw '安装状态记录缺失，未部署程序文件。' }
$journal = [IO.File]::ReadAllText($journalPath) | ConvertFrom-Json
if ($journal.phase -ne 'deploying') { throw '安装状态不允许部署暂存 payload。' }
$attemptId = [string]$journal.attemptId
if (-not $attemptId) { throw '安装状态缺少尝试编号，未部署程序文件。' }

$totalFiles = $entries.Count
$totalBytes = [Int64](($entries | Measure-Object -Property Bytes -Sum).Sum)
$processedFiles = 0
$processedBytes = 0L
$deployWatch = [Diagnostics.Stopwatch]::StartNew()
$lastReported = 0L
Write-NovoraProgress -Stage deploy -Item "校验完成，准备切换程序文件" -Current 0 -Total $totalFiles -ElapsedSeconds 0 -BytesCurrent 0 -BytesTotal $totalBytes -FilesCurrent 0 -FilesTotal $totalFiles
foreach ($entry in $entries) {
  $destination = $entry.Destination
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $destination) | Out-Null
  $temporary = "$destination.novora-$attemptId.partial"
  $previous = "$destination.novora-$attemptId.previous"
  try {
    $inputStream = $null
    $outputStream = $null
    try {
      $inputStream = [IO.File]::OpenRead($entry.Source)
      $outputStream = [IO.File]::Open($temporary, [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $buffer = New-Object byte[] (1024 * 1024)
      $currentFileBytes = 0L
      while (($read = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $outputStream.Write($buffer, 0, $read)
        $currentFileBytes += $read
        $now = $deployWatch.ElapsedMilliseconds
        if ($now - $lastReported -ge 500) {
          $doneBytes = $processedBytes + $currentFileBytes
          Write-NovoraProgress -Stage deploy -Item "正在部署 $($entry.Name)（文件 $($processedFiles + 1) / $totalFiles）" -Current $processedFiles -Total $totalFiles -ElapsedSeconds ([int]$deployWatch.Elapsed.TotalSeconds) -BytesCurrent $doneBytes -BytesTotal $totalBytes -FilesCurrent ($processedFiles + 1) -FilesTotal $totalFiles
          $lastReported = $now
        }
      }
      $outputStream.Flush()
    } finally {
      if ($outputStream) { $outputStream.Dispose() }
      if ($inputStream) { $inputStream.Dispose() }
    }
    $sourceMetadata = Get-Item -LiteralPath $entry.Source
    [IO.File]::SetCreationTimeUtc($temporary, $sourceMetadata.CreationTimeUtc)
    [IO.File]::SetLastWriteTimeUtc($temporary, $sourceMetadata.LastWriteTimeUtc)
    if (Test-Path -LiteralPath $destination -PathType Leaf) {
      [IO.File]::Replace($temporary, $destination, $previous, $true)
      if (Test-Path -LiteralPath $previous -PathType Leaf) { Remove-Item -LiteralPath $previous -Force }
    } else {
      [IO.File]::Move($temporary, $destination)
    }
    [IO.File]::SetAttributes($destination, $sourceMetadata.Attributes)
  } finally {
    if (Test-Path -LiteralPath $temporary -PathType Leaf) { Remove-Item -LiteralPath $temporary -Force }
    if (Test-Path -LiteralPath $previous -PathType Leaf) { Remove-Item -LiteralPath $previous -Force }
  }
  $processedFiles++
  $processedBytes += [Int64]$entry.Bytes
  if ($processedFiles -eq $totalFiles -or $deployWatch.ElapsedMilliseconds - $lastReported -ge 500) {
    Write-NovoraProgress -Stage deploy -Item "正在部署 $($entry.Name)（文件 $processedFiles / $totalFiles）" -Current $processedFiles -Total $totalFiles -ElapsedSeconds ([int]$deployWatch.Elapsed.TotalSeconds) -BytesCurrent $processedBytes -BytesTotal $totalBytes -FilesCurrent $processedFiles -FilesTotal $totalFiles
    $lastReported = $deployWatch.ElapsedMilliseconds
  }
}
Update-NovoraInstallJournal -DataRoot $DataRoot -Phase 'files-switched' -AttemptId $attemptId | Out-Null
Write-NovoraProgress -Stage deploy -Item "程序文件已部署（$totalFiles / $totalFiles）" -Status succeeded -Current $totalFiles -Total $totalFiles -ElapsedSeconds ([int]$deployWatch.Elapsed.TotalSeconds) -BytesCurrent $totalBytes -BytesTotal $totalBytes -FilesCurrent $totalFiles -FilesTotal $totalFiles
