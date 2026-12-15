#define AppVersion "0.12.11"
#define ProjectUrl "https://github.com/deadexpensive-oss/soundcloud-rust-desktop"
#define PayloadName "soundwave-" + AppVersion + "-Windows-x64.zip"
#define PayloadUrl ProjectUrl + "/releases/download/v" + AppVersion + "/" + PayloadName
#define PayloadSha256 "3236fbf50ac5ef013ecf9cd8b1a691b6ee5ee261c4ac0efd5b28f3a225725cff"
#define PayloadExtractedSize "3551601"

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

[Files]
Source: "{#PayloadUrl}"; DestDir: "{app}"; DestName: "{#PayloadName}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: not IsPlayerUpdate; Flags: external download extractarchive ignoreversion
; The player already downloaded this ZIP from the same GitHub release. Check it again
; against the digest compiled into this installer before installing any files.
Source: "{src}\{#PayloadName}"; DestDir: "{app}"; \
    ExternalSize: {#PayloadExtractedSize}; Hash: "{#PayloadSha256}"; \
    Check: IsPlayerUpdate; Flags: external extractarchive ignoreversion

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
