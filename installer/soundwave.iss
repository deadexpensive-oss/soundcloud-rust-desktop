#define AppVersion "0.12.13"
#define ProjectUrl "https://github.com/deadexpensive-oss/soundcloud-rust-desktop"
#define PayloadName "soundwave-" + AppVersion + "-Windows-x64.zip"
#define PayloadUrl ProjectUrl + "/releases/download/v" + AppVersion + "/" + PayloadName
#define PayloadSha256 "54e663e1f1a4df92b75e3330a9f871a8e099d953d9f083722496dc5116a18655"
#define PayloadExtractedSize "3972497"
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
Name: "soundwavelinks"; Description: "Открывать ссылки soundwave:// и подключить мост для расширения браузера"; Flags: unchecked; Check: CanRegisterLinks

[Files]
Source: "{#PayloadUrl}"; DestDir: "{app}"; DestName: "{#PayloadName}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: not IsPlayerUpdate; Flags: external download extractarchive ignoreversion
; The player already downloaded this ZIP from the same GitHub release. Check it again
; against the digest compiled into this installer before installing any files.
Source: "{src}\{#PayloadName}"; DestDir: "{app}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: IsPlayerUpdate; Flags: external extractarchive ignoreversion
; The verified ZIP contains the browser bridge and extension for both install modes.

[Registry]
Root: HKCU; Subkey: "Software\Classes\soundwave"; ValueType: string; ValueData: "URL:soundwave"; Flags: uninsdeletekey; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Classes\soundwave"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Classes\soundwave\DefaultIcon"; ValueType: string; ValueData: """{app}\soundwave.exe"",0"; Tasks: soundwavelinks
Root: HKCU; Subkey: "Software\Classes\soundwave\shell\open\command"; ValueType: string; ValueData: """{app}\soundwave.exe"" --open ""%1"""; Tasks: soundwavelinks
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
function IsPlayerUpdate: Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:SOUNDWAVEUPDATE|0}') = '1');
end;

function CanRegisterLinks: Boolean;
begin
  { Only prompt on interactive installation. Never replace another handler. }
  Result := (not WizardSilent) and
    (not RegKeyExists(HKCR, 'soundwave')) and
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
