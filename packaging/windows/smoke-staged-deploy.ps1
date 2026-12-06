#requires -Version 5.1
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('novora-staged-deploy-' + [Guid]::NewGuid().ToString('N'))
$install = Join-Path $root 'program'
$data = Join-Path $root 'data'
$stage = Join-Path $install '.novora-staging\2.8.4'
$scriptPath = Join-Path $PSScriptRoot 'deploy-staged-payload.ps1'
function Assert($condition, $message) { if (-not $condition) { throw $message }; Write-Output "PASS: $message" }
function Import-ProductionFunction([string]$Name) {
  $tokens = $null
  $errors = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$errors)
  $definition = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $Name }, $true)
  if (-not $definition) { throw "Missing production helper: $Name" }
  return $definition.Extent.Text
}
Invoke-Expression (Import-ProductionFunction 'Get-NovoraExistingPayloadBytes')
Invoke-Expression (Import-ProductionFunction 'Get-NovoraDeploymentSpaceRequirement')
$spaceEntries = @(
  [pscustomobject]@{ Bytes = 120L; ExistingBytes = 0L }
  [pscustomobject]@{ Bytes = 80L; ExistingBytes = 20L }
  [pscustomobject]@{ Bytes = 10L; ExistingBytes = 200L }
)
$spaceRequirement = Get-NovoraDeploymentSpaceRequirement $spaceEntries
Assert ($spaceRequirement -eq 200L) 'space preflight accounts for cumulative growth plus the next partial copy, including ordered shrinkage'
$regularFileSpace = Get-NovoraExistingPayloadBytes ([pscustomobject]@{ Length = 200L; Attributes = [IO.FileAttributes]::Archive })
$sparseFileSpace = Get-NovoraExistingPayloadBytes ([pscustomobject]@{ Length = 200L; Attributes = [IO.FileAttributes]::SparseFile })
$compressedFileSpace = Get-NovoraExistingPayloadBytes ([pscustomobject]@{ Length = 200L; Attributes = [IO.FileAttributes]::Compressed })
Assert ($regularFileSpace -eq 200L -and $sparseFileSpace -eq 0L -and $compressedFileSpace -eq 0L) 'space preflight never credits sparse or compressed old-file bytes as reclaimable'
$installerSource = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Novora.iss'))
$runnerSource = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'install-runner.ps1'))
$clearStart = $installerSource.IndexOf("'-QuarantineStagingOnly -CurrentStagingOnly -StagingRoot", [StringComparison]::Ordinal)
$extractStart = $installerSource.IndexOf("ExtractTemporaryFile('install-runner.ps1')", [StringComparison]::Ordinal)
Assert ($clearStart -ge 0 -and $extractStart -ge 0 -and $installerSource.Contains('-FullInstall -StagingRoot') -and -not $installerSource.Contains('DelTree(StagingRoot')) 'Inno delegates full install, cleanup and recovery to the maintenance runner'
Assert ($installerSource.Contains('Name: "chinesesimp"; MessagesFile: "Languages\ChineseSimplified.isl"') -and $installerSource.Contains('AppName=Novora 学校服务端')) 'installer UI uses its bundled Simplified Chinese language'
Assert ($runnerSource.Contains('$form.TopMost = $true') -and $runnerSource.Contains('$event.bytesCurrent / [double]$event.bytesTotal')) 'maintenance progress window stays visible and renders byte progress'
Assert ($runnerSource.Contains('if ($ClearStagingOnly)') -and $runnerSource.Contains('if ($RecoveryOnly)') -and $runnerSource.Contains("-Stage cleanup -Item") -and $runnerSource.Contains('restore-install-services.ps1')) 'runner exposes cleanup and recovery stages through the maintenance progress window'
function Write-FixtureManifest([string[]]$Files) {
  [IO.File]::WriteAllText((Join-Path $stage 'payload-files.json'), ($Files | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))
}
New-Item -ItemType Directory -Force -Path $stage, (Join-Path $data 'config') | Out-Null
try {
  [IO.File]::WriteAllText((Join-Path $install 'package.json'), '{"version":"2.8.3"}')
  [IO.File]::WriteAllText((Join-Path $stage 'package.json'), '{"version":"2.8.4"}')
  New-Item -ItemType Directory -Force -Path (Join-Path $stage 'server-build') | Out-Null
  [IO.File]::WriteAllText((Join-Path $stage 'server-build\serve.js'), 'new-payload')
  Write-FixtureManifest @('package.json', 'server-build/serve.js', 'payload-files.json')
  . (Join-Path $PSScriptRoot 'operation-progress.ps1')
  Update-NovoraInstallJournal -DataRoot $data -Phase 'deploying' -ProductVersion '2.8.4' | Out-Null
  $previousProgress = $env:NOVORA_PROGRESS_FILE
  $env:NOVORA_PROGRESS_FILE = Join-Path $root 'progress.json'
  & $scriptPath -InstallRoot $install -StagingRoot $stage -DataRoot $data
  $progress = [IO.File]::ReadAllText($env:NOVORA_PROGRESS_FILE) | ConvertFrom-Json
  Assert ($progress.filesCurrent -eq 3 -and $progress.filesTotal -eq 3 -and $progress.bytesCurrent -gt 0 -and $progress.bytesCurrent -eq $progress.bytesTotal -and $progress.current -eq $progress.total) 'deployment reports completed file and byte counts'
  $env:NOVORA_PROGRESS_FILE = $previousProgress
  Assert (([IO.File]::ReadAllText((Join-Path $install 'package.json')) | ConvertFrom-Json).version -eq '2.8.4') 'validated payload replaces existing managed file'
  Assert ([IO.File]::ReadAllText((Join-Path $install 'server-build\serve.js')) -eq 'new-payload') 'validated payload creates nested managed file'
  $journal = [IO.File]::ReadAllText((Join-Path $data 'config\windows-install-state.json')) | ConvertFrom-Json
  Assert ($journal.phase -eq 'files-switched') 'successful file switch advances install journal'

  # A destination parent conflict must be rejected during the complete preflight,
  # before an earlier manifest entry can replace an active file.
  $journal.attemptId = [Guid]::NewGuid().ToString('N')
  $journal.phase = 'deploying'
  [IO.File]::WriteAllText((Join-Path $data 'config\windows-install-state.json'), ($journal | ConvertTo-Json -Depth 4))
  Remove-Item -LiteralPath (Join-Path $install 'server-build') -Recurse -Force
  [IO.File]::WriteAllText((Join-Path $install 'server-build'), 'blocking file')
  [IO.File]::WriteAllText((Join-Path $stage 'package.json'), '{"version":"2.8.5"}')
  $rejected = $false
  try { & $scriptPath -InstallRoot $install -StagingRoot $stage -DataRoot $data } catch { $rejected = $true }
  Assert ($rejected -and ([IO.File]::ReadAllText((Join-Path $install 'package.json')) | ConvertFrom-Json).version -eq '2.8.4') 'destination parent conflict is rejected before any active file changes'
  Remove-Item -LiteralPath (Join-Path $install 'server-build') -Force
  New-Item -ItemType Directory -Path (Join-Path $install 'server-build') | Out-Null
  [IO.File]::WriteAllText((Join-Path $install 'server-build\serve.js'), 'new-payload')

  $journal.attemptId = [Guid]::NewGuid().ToString('N')
  $journal.phase = 'deploying'
  [IO.File]::WriteAllText((Join-Path $data 'config\windows-install-state.json'), ($journal | ConvertTo-Json -Depth 4))
  Remove-Item -LiteralPath (Join-Path $stage 'server-build\serve.js') -Force
  $rejected = $false
  try { & $scriptPath -InstallRoot $install -StagingRoot $stage -DataRoot $data } catch { $rejected = $true }
  Assert ($rejected -and ([IO.File]::ReadAllText((Join-Path $install 'server-build\serve.js')) -eq 'new-payload')) 'missing staged file is rejected before changing active files'

  [IO.File]::WriteAllText((Join-Path $stage 'server-build\serve.js'), 'newer-payload')
  Write-FixtureManifest @('package.json', '../outside.txt', 'payload-files.json')
  $rejected = $false
  try { & $scriptPath -InstallRoot $install -StagingRoot $stage -DataRoot $data } catch { $rejected = $true }
  Assert ($rejected -and -not (Test-Path -LiteralPath (Join-Path $root 'outside.txt'))) 'traversal manifest is rejected before deployment'
  Assert (@(Get-ChildItem -LiteralPath $install -Filter '*.novora-*.partial' -File -Recurse).Count -eq 0) 'deployment leaves no partial files after rejected input'
  Write-Output 'STAGED DEPLOY SMOKE PASS (disposable directories only)'
} finally { $env:NOVORA_PROGRESS_FILE = $previousProgress; Write-Output "Retained isolated fixtures: $root" }
