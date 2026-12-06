[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][string]$Stage,
  [Parameter(Mandatory=$true)][string]$Output,
  [Parameter(Mandatory=$true)][string]$Repository,
  [Parameter(Mandatory=$true)][string]$MinimumVersion,
  [Parameter(Mandatory=$true)][string]$NotesFile,
  [Parameter(Mandatory=$true)][string]$SigningKeyFile,
  [string]$SetupFile,
  [string]$SetupUrl,
  [string]$PackageUrl,
  [ValidateSet('server','web','api','client')][string]$PayloadType = 'server',
  [string]$RequiresApiMinimum,
  [string]$RequiresApiMaximum,
  [string]$RequiresWebMinimum,
  [string]$RequiresWebMaximum
)
$ErrorActionPreference = 'Stop'
if ([bool]$SetupFile -ne [bool]$SetupUrl) { throw 'SetupFile 和 SetupUrl 必须同时提供。' }
$packageArguments = @($Stage, $Output, $Repository, $MinimumVersion, $NotesFile, $SigningKeyFile)
if ($SetupFile) { $packageArguments += @($SetupFile, $SetupUrl) }
if ($PackageUrl) { $packageArguments += @('--package-url', $PackageUrl) }
$packageArguments += @('--payload-type', $PayloadType)
if ($RequiresApiMinimum) { $packageArguments += @('--requires-api-min', $RequiresApiMinimum) }
if ($RequiresApiMaximum) { $packageArguments += @('--requires-api-max', $RequiresApiMaximum) }
if ($RequiresWebMinimum) { $packageArguments += @('--requires-web-min', $RequiresWebMinimum) }
if ($RequiresWebMaximum) { $packageArguments += @('--requires-web-max', $RequiresWebMaximum) }
dotnet run --project (Join-Path $PSScriptRoot 'Novora.Update.Packager\Novora.Update.Packager.csproj') -c Release -- @packageArguments
if ($LASTEXITCODE -ne 0) { throw '应用更新包构建失败，未发布任何文件。' }
