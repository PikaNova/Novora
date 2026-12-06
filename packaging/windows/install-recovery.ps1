# Only program files are snapshotted. PostgreSQL data and credentials stay in DataRoot.
function Get-NovoraPayloadFiles([string]$Root, [string]$Relative = '') {
  $directory = if ($Relative) { Join-Path $Root $Relative } else { $Root }
  if (-not (Test-Path -LiteralPath $directory)) { return }
  foreach ($entry in Get-ChildItem -LiteralPath $directory -Force) {
    if (-not $Relative -and ($entry.Name -in @('versions', '.novora-staging') -or $entry.Name -match '^unins\d+\.(exe|dat|msg)$')) { continue }
    if ($Relative -eq 'updater' -and ($entry.PSIsContainer -or $entry.Name -notmatch '\.(exe|dll|pdb|deps\.json|runtimeconfig\.json)$' -and $entry.Name -ne 'trust.json')) { continue }
    if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '程序目录包含链接，无法安全执行覆盖安装。' }
    $name = if ($Relative) { "$Relative\$($entry.Name)" } else { $entry.Name }
    if ($entry.PSIsContainer) { Get-NovoraPayloadFiles $Root $name } else { $name }
  }
}

function Resolve-NovoraPayloadFile([string]$Root, [string]$Name) {
  if (-not $Name -or [IO.Path]::IsPathRooted($Name) -or $Name -match '(^|[\\/])\.\.?([\\/]|$)|:' -or
      ($Name -split '[\\/]')[0] -eq 'versions' -or $Name -match '^unins\d+\.(exe|dat|msg)$') { throw '程序文件清单包含无效路径。' }
  if ($Name -match '^updater[\\/]' -and $Name -notmatch '^updater[\\/][^\\/]+\.(exe|dll|pdb|deps\.json|runtimeconfig\.json)$' -and $Name -ne 'updater\trust.json' -and $Name -ne 'updater/trust.json') { throw '文件清单不得修改更新器运行记录。' }
  $prefix = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
  $path = [IO.Path]::GetFullPath((Join-Path $Root $Name))
  if (-not $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { throw '程序文件清单超出安装目录。' }
  $parent = $path
  while ($parent -and $parent.Length -ge $prefix.Length) {
    if ((Test-Path -LiteralPath $parent) -and ((Get-Item -LiteralPath $parent -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw '程序文件路径包含链接。' }
    $parent = Split-Path $parent -Parent
  }
  return $path
}

function Copy-NovoraPayloadFiles([string]$Source, [string]$Destination, [string[]]$Names) {
  foreach ($name in $Names) {
    $from = Resolve-NovoraPayloadFile $Source $name
    $to = Resolve-NovoraPayloadFile $Destination $name
    New-Item -ItemType Directory -Force -Path (Split-Path $to -Parent) | Out-Null
    Copy-Item -LiteralPath $from -Destination $to -Force
  }
}
