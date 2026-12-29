#define AppVersion "0.12.16"
#define ProjectUrl "https://github.com/deadexpensive-oss/soundcloud-rust-desktop"
#define PayloadName "soundwave-" + AppVersion + "-Windows-x64.zip"
#define PayloadUrl ProjectUrl + "/releases/download/v" + AppVersion + "/" + PayloadName
#define PayloadSha256 "c90c7306af20ee56768af0dff190c12ef93c87f3d930db11c16733d5efe2db42"
#define PayloadExtractedSize "10919210"
#define LinkHost "NativeMessagingHosts\io.github.deadexpensive_oss.soundwave"

[Setup]
AppId={{BA32C3C4-1253-4930-B712-A4A5E204724C}
AppName=soundwave
AppVersion={#AppVersion}
AppPublisher=deadexpensive-oss
AppPublisherURL={#ProjectUrl}
VersionInfoVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\soundwave
DisableDirPage=no
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
SetupIconFile=..\src\assets\soundwave.ico
UninstallDisplayIcon={app}\soundwave.exe
Uninstallable=KeepUninstaller
OutputDir=..\target\installer
OutputBaseFilename=soundwave-{#AppVersion}-Setup-x64
ArchiveExtraction=full
WizardStyle=modern

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "roomlinks"; Description: "Открывать приглашения в комнаты и ссылки soundwave:// в плеере"; Check: CanRegisterProtocol
Name: "soundwavelinks"; Description: "Подключить мост для расширения браузера SoundCloud"; Flags: unchecked; Check: CanRegisterLinks

[Files]
Source: "{#PayloadUrl}"; DestDir: "{app}"; DestName: "{#PayloadName}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: not IsPlayerUpdate; Flags: external download extractarchive recursesubdirs ignoreversion
; The player already downloaded this ZIP from the same GitHub release. Check it again
; against the digest compiled into this installer before installing any files.
Source: "{src}\{#PayloadName}"; DestDir: "{app}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: IsPlayerUpdate; Flags: external extractarchive recursesubdirs ignoreversion
; The verified ZIP contains the browser bridge and extension for both install modes.

[Registry]
Root: HKCU; Subkey: "Software\Classes\soundwave"; ValueType: string; ValueData: "URL:soundwave"; Flags: uninsdeletekey; Tasks: roomlinks
Root: HKCU; Subkey: "Software\Classes\soundwave"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Tasks: roomlinks
Root: HKCU; Subkey: "Software\Classes\soundwave\DefaultIcon"; ValueType: string; ValueData: """{app}\soundwave.exe"",0"; Tasks: roomlinks
Root: HKCU; Subkey: "Software\Classes\soundwave\shell\open\command"; ValueType: string; ValueData: """{app}\soundwave.exe"" --open ""%1"""; Tasks: roomlinks
Root: HKCU; Subkey: "Software\Google\Chrome\{#LinkHost}"; ValueType: string; ValueData: "{app}\browser\soundwave-chromium.json"; Flags: uninsdeletekey; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Microsoft\Edge\{#LinkHost}"; ValueType: string; ValueData: "{app}\browser\soundwave-chromium.json"; Flags: uninsdeletekey; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Chromium\{#LinkHost}"; ValueType: string; ValueData: "{app}\browser\soundwave-chromium.json"; Flags: uninsdeletekey; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Mozilla\{#LinkHost}"; ValueType: string; ValueData: "{app}\browser\soundwave-firefox.json"; Flags: uninsdeletekey; Tasks: soundwavelinks

[Icons]
Name: "{userprograms}\soundwave"; Filename: "{app}\soundwave.exe"; WorkingDir: "{app}"; Check: not IsPlayerUpdate
Name: "{userdesktop}\soundwave"; Filename: "{app}\soundwave.exe"; WorkingDir: "{app}"; Tasks: desktopicon; Check: not IsPlayerUpdate

[Run]
Filename: "{app}\soundwave.exe"; Description: "{cm:LaunchProgram,soundwave}"; \
    WorkingDir: "{app}"; Flags: postinstall nowait skipifsilent
Filename: "{app}\soundwave.exe"; WorkingDir: "{app}"; Check: IsPlayerUpdate; Flags: nowait

[Code]
const
  SHCNE_UPDATEITEM = $2000;
  SHCNF_PATHW = $0005;
  SHCNF_FLUSHNOWAIT = $3000;
  SHGFI_SYSICONINDEX = $4000;

type
  TShellFileInfo = record
    Icon: THandle;
    Index: Integer;
    Attributes: Cardinal;
    DisplayName: array[0..259] of Word;
    TypeName: array[0..79] of Word;
  end;

function ShellFileInfo(Path: String; Attributes: Cardinal; var Info: TShellFileInfo;
  InfoSize, Flags: Cardinal): THandle;
  external 'SHGetFileInfoW@shell32.dll stdcall';
procedure ShellUpdateImage(Path: String; IconIndex: Integer; Flags: Cardinal; ImageIndex: Integer);
  external 'SHUpdateImageW@shell32.dll stdcall';
procedure ShellItemChanged(Event: Integer; Flags: Cardinal; Path: String; Reserved: THandle);
  external 'SHChangeNotify@shell32.dll stdcall';

function KeepUninstaller: Boolean; forward;

procedure NotifyItem(const Path: String);
begin
  if FileExists(Path) then
    ShellItemChanged(SHCNE_UPDATEITEM, SHCNF_PATHW or SHCNF_FLUSHNOWAIT, Path, 0);
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  Player: String;
  Info: TShellFileInfo;
begin
  if CurStep <> ssPostInstall then Exit;
  { Updates keep the same executable path. Refresh just its Shell image and
    existing shortcuts, without rewriting user shortcuts or clearing global caches. }
  Player := ExpandConstant('{app}\soundwave.exe');
  if not FileExists(Player) then Exit;
  try
    if ShellFileInfo(Player, 0, Info, SizeOf(Info), SHGFI_SYSICONINDEX) <> 0 then
      if Info.Index > 0 then ShellUpdateImage(Player, 0, 0, Info.Index);
    NotifyItem(Player);
    if KeepUninstaller then
    begin
      NotifyItem(ExpandConstant('{userprograms}\soundwave.lnk'));
      NotifyItem(ExpandConstant('{userdesktop}\soundwave.lnk'));
    end;
    Log('Notified Windows Shell about the soundwave icon.');
  except
    Log('Shell icon refresh unavailable. Installation can continue.');
  end;
end;

function IsPlayerUpdate: Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:SOUNDWAVEUPDATE|0}') = '1');
end;

function CanRegisterProtocol: Boolean;
begin
  Result := (not WizardSilent) and (not RegKeyExists(HKCR, 'soundwave'));
end;

function CanRegisterLinks: Boolean;
begin
  { Only prompt on interactive installation. Never replace another handler. }
  Result := (not WizardSilent) and
    (not RegKeyExists(HKCU, 'Software\Google\Chrome\{#LinkHost}')) and
    (not RegKeyExists(HKCU, 'Software\Microsoft\Edge\{#LinkHost}')) and
    (not RegKeyExists(HKCU, 'Software\Chromium\{#LinkHost}')) and
    (not RegKeyExists(HKCU, 'Software\Mozilla\{#LinkHost}'));
end;

function KeepUninstaller: Boolean;
var
  InstalledDir: String;
begin
  Result := True;
  if IsPlayerUpdate then
  begin
    { Updating a ZIP copy must not register an installation or move an existing one. }
    Result := RegQueryStringValue(HKCU,
      'Software\Microsoft\Windows\CurrentVersion\Uninstall\{BA32C3C4-1253-4930-B712-A4A5E204724C}_is1',
      'Inno Setup: App Path', InstalledDir) and
      (CompareText(RemoveBackslashUnlessRoot(InstalledDir),
        RemoveBackslashUnlessRoot(ExpandConstant('{param:DIR|}'))) = 0);
  end;
end;
