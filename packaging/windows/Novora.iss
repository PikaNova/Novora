#define AppName "Novora School Server"
#define AppId "4B9F8E0C-7A58-4F2D-BF62-4E9E7F5E8C12"
#ifndef AppVersion
  #error build.ps1 must pass /DAppVersion with the repository package.json version (npm run windows:package)
  #define AppVersion "0.0.0"
#endif
#ifndef PayloadDir
  #define PayloadDir "..\..\artifacts\windows\stage"
#endif
#ifndef InstallerOutputDir
  #define InstallerOutputDir "..\..\artifacts\windows\installer"
#endif

[Setup]
AppId={{4B9F8E0C-7A58-4F2D-BF62-4E9E7F5E8C12}
AppName=Novora 学校服务端
AppVersion={#AppVersion}
DefaultDirName={autopf}\Novora
DefaultGroupName=Novora
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
OutputDir={#InstallerOutputDir}
OutputBaseFilename=Novora-Setup-{#AppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
Uninstallable=yes
SetupIconFile=Assets\favicon.ico
UninstallDisplayIcon={app}\favicon.ico

[Languages]
Name: "chinesesimp"; MessagesFile: "Languages\ChineseSimplified.isl"

[Files]
; Staged copies, so the runner and its version-stamped helper match the deployed payload.
Source: "{#PayloadDir}\install-runner.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\operation-progress.ps1"; Flags: dontcopy
Source: "install-preflight.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\vc_redist.x64.exe"; Flags: dontcopy
Source: "{#PayloadDir}\NovoraMaintenance.exe"; Flags: dontcopy
Source: "{#PayloadDir}\backup.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\prepare-install.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\restore-install-services.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\install-recovery.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\deploy-staged-payload.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\repair-install.ps1"; Flags: dontcopy
Source: "{#PayloadDir}\payload-files.json"; Flags: dontcopy
; A clean install is intentionally a direct Inno copy. Existing installs stay isolated in staging
; until NovoraMaintenance validates, snapshots and commits the payload.
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion; Check: IsFreshInstall
Source: "{#PayloadDir}\*"; DestDir: "{code:GetStagingRoot}"; Flags: recursesubdirs ignoreversion; Check: IsExistingInstall

[Icons]
Name: "{userdesktop}\Novora"; Filename: "{app}\NovoraLauncher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\favicon.ico"; Check: IsFreshInstall
Name: "{group}\Novora"; Filename: "{app}\NovoraLauncher.exe"; WorkingDir: "{app}"; IconFilename: "{app}\favicon.ico"; Check: IsFreshInstall
Name: "{group}\Novora 托盘"; Filename: "{app}\NovoraLauncher.exe"; Parameters: "--tray-host"; WorkingDir: "{app}"; IconFilename: "{app}\favicon.ico"; Check: IsFreshInstall
Name: "{userstartup}\Novora 托盘"; Filename: "{app}\NovoraLauncher.exe"; Parameters: "--tray-host"; WorkingDir: "{app}"; IconFilename: "{app}\favicon.ico"; Check: IsFreshInstall

[Run]
; runasoriginaluser keeps the finish-page wizard off the installer's administrator token.
; The hidden handoff waits for Setup and its bootstrapper to exit before starting initialization/UAC.
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ""{app}\launch-setup.ps1"" -InstallRoot ""{app}"" -SetupProcessId ""{code:GetSetupProcessId}"""; Flags: postinstall nowait runhidden skipifsilent runasoriginaluser; Description: "安装程序退出后打开 Novora 初始化向导"; Check: ShouldLaunchSetup

[Code]
var
  InstallCommitted: Boolean;
  RepairMode: Boolean;
  StagingRoot: String;
  StagingSuffix: String;
  StagingCleanupAttempted: Boolean;
  ExistingInstall: Boolean;
  RuntimeNeedsRestart: Boolean;

function GetCurrentProcessId: LongWord;
  external 'GetCurrentProcessId@kernel32.dll stdcall';
function GetTickCount: LongWord;
  external 'GetTickCount@kernel32.dll stdcall';

function HasCmdLineParam(const Param: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Param) = 0 then begin
      Result := True;
      exit;
    end;
end;

function GetStagingRoot(Param: String): String;
begin
  Result := ExpandConstant('{app}\.novora-staging\{#AppVersion}-') + StagingSuffix;
end;

function IsExistingInstall: Boolean;
begin
  Result := ExistingInstall;
end;

function IsFreshInstall: Boolean;
begin
  Result := not ExistingInstall and not RepairMode;
end;

function GetSetupProcessId(Param: String): String;
begin
  Result := IntToStr(GetCurrentProcessId());
end;

function InitializeSetup: Boolean;
begin
  RepairMode := HasCmdLineParam('/NOVORAREPAIR');
  StagingSuffix := IntToStr(GetCurrentProcessId()) + '-' + IntToStr(GetTickCount());
  Result := True;
end;

function ShouldLaunchSetup: Boolean;
begin
  Result := IsFreshInstall and InstallCommitted and not RuntimeNeedsRestart;
end;

function RunInstallerStep(const Extra: String; const ShowMaintenance: Boolean): Boolean;
var
  ResultCode: Integer;
  Parameters: String;
  MaintenancePath: String;
  ShowMode: Integer;
begin
  MaintenancePath := ExpandConstant('{app}\NovoraMaintenance.exe');
  if FileExists(ExpandConstant('{tmp}\NovoraMaintenance.exe')) then MaintenancePath := ExpandConstant('{tmp}\NovoraMaintenance.exe');
  if not FileExists(MaintenancePath) then begin Result := False; exit; end;
  Parameters := '--runner "' + ExpandConstant('{tmp}\install-runner.ps1') + '" --install-root "' + ExpandConstant('{app}') + '" --data-root "' + ExpandConstant('{commonappdata}\Novora') + '" --target-version "{#AppVersion}"';
  if ShowMaintenance then ShowMode := SW_SHOW
  else begin
    ShowMode := SW_HIDE;
    Parameters := '--silent ' + Parameters;
  end;
  Parameters := Parameters + ' -- ' + Extra + ' -DesktopPath "' + ExpandConstant('{userdesktop}') + '"';
  if ShowMaintenance then WizardForm.Hide;
  try
    Result := Exec(MaintenancePath, Parameters, ExpandConstant('{app}'), ShowMode, ewWaitUntilTerminated, ResultCode);
    Log(Format('NovoraMaintenance: started=%d, code=%d', [Ord(Result), ResultCode]));
    if Result then Result := ResultCode = 0;
  finally
    if ShowMaintenance then begin
      WizardForm.Show;
      WizardForm.BringToFront;
    end;
  end;
end;

function CleanupStaging: Boolean;
var
  Extra: String;
begin
  Result := True;
  if StagingCleanupAttempted then exit;
  StagingCleanupAttempted := True;
  if (StagingRoot = '') or not FileExists(ExpandConstant('{tmp}\install-runner.ps1')) then exit;
  Extra := '-QuarantineStagingOnly -CurrentStagingOnly -StagingRoot "' + StagingRoot + '"';
  if not WizardSilent then WizardForm.Hide;
  try
    Result := RunInstallerStep(Extra, False);
  finally
    if not WizardSilent then begin
      WizardForm.Show;
      WizardForm.BringToFront;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  InstallRoot, RegisteredRoot, RuntimeLog, RuntimeVersion: String;
  RuntimeInstalled: Cardinal;
begin
  Result := '';
  InstallRoot := ExpandConstant('{app}');
  ExistingInstall := FileExists(InstallRoot + '\package.json') or
    FileExists(InstallRoot + '\active-version.json') or
    FileExists(InstallRoot + '\NovoraServiceHost.exe') or
    FileExists(InstallRoot + '\NovoraLauncher.exe');
  if RegQueryStringValue(HKLM, 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#AppId}_is1', 'InstallLocation', RegisteredRoot) and (RegisteredRoot <> '') then begin
    if CompareText(RemoveBackslashUnlessRoot(RegisteredRoot), RemoveBackslashUnlessRoot(InstallRoot)) <> 0 then begin
      Result := '已有 Novora 安装位于 ' + RegisteredRoot + '。请使用原安装目录升级或修复。';
      exit;
    end;
    ExistingInstall := True;
  end;
  if RepairMode and not IsExistingInstall then begin
    Result := '未找到可修复的 Novora 安装。请移除 /NOVORAREPAIR 后执行全新安装。';
    exit;
  end;
  if IsFreshInstall then begin
    StagingRoot := '';
    ExtractTemporaryFile('install-preflight.ps1');
    if not Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + ExpandConstant('{tmp}\install-preflight.ps1') +
      '" -InstallRoot "' + ExpandConstant('{app}') + '" -DataRoot "' + ExpandConstant('{commonappdata}\Novora') + '"',
      '', SW_HIDE, ewWaitUntilTerminated, ResultCode) or (ResultCode <> 0) then begin
      Result := '首次安装预检未通过；未复制程序文件，请检查 ProgramData\Novora\logs\install-preflight.log；若该目录不可写，请查看 %TEMP%\Novora-install-preflight.log。';
      exit;
    end;
    RuntimeInstalled := 0;
    RuntimeVersion := '';
    if RegQueryDWordValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', RuntimeInstalled) and
      (RuntimeInstalled = 1) and
      RegQueryStringValue(HKLM64, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Version', RuntimeVersion) and
      (CompareText(RuntimeVersion, 'v14.0.0.0') >= 0) then
      exit;
    ExtractTemporaryFile('vc_redist.x64.exe');
    RuntimeLog := ExpandConstant('{commonappdata}\Novora\logs\vc-runtime-install.log');
    if not ForceDirectories(ExtractFileDir(RuntimeLog)) or
      not Exec(ExpandConstant('{tmp}\vc_redist.x64.exe'), '/install /quiet /norestart /log "' + RuntimeLog + '"',
        '', SW_HIDE, ewWaitUntilTerminated, ResultCode) or
      ((ResultCode <> 0) and (ResultCode <> 1638) and (ResultCode <> 3010)) then begin
      Result := 'Windows x64 运行库安装未完成（代码 ' + IntToStr(ResultCode) + '）。请查看 ' + RuntimeLog + '。';
      exit;
    end;
    RuntimeNeedsRestart := ResultCode = 3010;
    NeedsRestart := RuntimeNeedsRestart;
  end else begin
    StagingRoot := GetStagingRoot('');
    ExtractTemporaryFile('install-runner.ps1');
    ExtractTemporaryFile('operation-progress.ps1');
    ExtractTemporaryFile('NovoraMaintenance.exe');
    StagingCleanupAttempted := False;
    ExtractTemporaryFile('backup.ps1');
    ExtractTemporaryFile('prepare-install.ps1');
    ExtractTemporaryFile('restore-install-services.ps1');
    ExtractTemporaryFile('install-recovery.ps1');
    ExtractTemporaryFile('deploy-staged-payload.ps1');
    ExtractTemporaryFile('repair-install.ps1');
    ExtractTemporaryFile('payload-files.json');
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  if CurStep = ssPostInstall then begin
    if RepairMode then begin
      WizardForm.StatusLabel.Caption := '正在修复受管程序文件与服务注册（保留数据）...';
      if not RunInstallerStep('-RepairOnly -StagingRoot "' + StagingRoot + '"', not WizardSilent) then
        RaiseException('Novora 修复未完成，修复恢复记录和程序快照已保留，请查看 ProgramData\Novora\logs。');
    end else if IsExistingInstall then begin
      WizardForm.StatusLabel.Caption := '正在执行完整维护事务（备份、部署、恢复）...';
      if not RunInstallerStep('-FullInstall -StagingRoot "' + StagingRoot + '"', not WizardSilent) then
        RaiseException('完整维护事务未完成，旧程序快照、journal 和恢复记录已保留，请查看 ProgramData\Novora\logs。');
    end;
    InstallCommitted := True;
    if IsExistingInstall then begin
      if not CleanupStaging then
        SuppressibleMsgBox('安装已完成，但暂存目录未能转入后台清理。残留目录已保留。', mbError, MB_OK, IDOK);
    end else begin
      InstallCommitted := True;
    end;
  end;
end;

function NeedRestart: Boolean;
begin
  Result := RuntimeNeedsRestart;
end;

procedure DeinitializeSetup;
begin
  if IsExistingInstall and not InstallCommitted and not CleanupStaging then
    SuppressibleMsgBox('安装暂存目录未能转入后台清理。残留目录已保留。', mbError, MB_OK, IDOK);
end;

function InitializeUninstall: Boolean;
begin
  Result := True;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  ResultCode: Integer;
  Parameters: String;
  Succeeded: Boolean;
  MaintenancePath: String;
begin
  if CurUninstallStep <> usUninstall then exit;
  MaintenancePath := ExpandConstant('{app}\NovoraMaintenance.exe');
  Parameters := '--runner "' + ExpandConstant('{app}\install-runner.ps1') + '" --install-root "' + ExpandConstant('{app}') + '" --data-root "' + ExpandConstant('{commonappdata}\Novora') + '"';
  if UninstallSilent then Parameters := '--silent ' + Parameters;
  Parameters := Parameters + ' -- -UninstallOnly -DesktopPath "' + ExpandConstant('{userdesktop}') + '"';
  if not UninstallSilent then UninstallProgressForm.Hide;
  try
    Succeeded := FileExists(MaintenancePath) and Exec(MaintenancePath, Parameters, ExpandConstant('{app}'), SW_SHOW, ewWaitUntilTerminated, ResultCode);
  finally
    if not UninstallSilent then begin
      UninstallProgressForm.Show;
      UninstallProgressForm.BringToFront;
    end;
  end;
  if Succeeded then Succeeded := ResultCode = 0;
  if not Succeeded then
    RaiseException('服务移除未完成，卸载已停止。请查看日志；上次软件更新需要恢复时先到 Windows 设置处理。');
end;

procedure DeinitializeUninstall;
begin
end;
