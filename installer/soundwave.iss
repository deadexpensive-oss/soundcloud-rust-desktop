#define AppVersion "0.12.9"
#define ProjectUrl "https://github.com/deadexpensive-oss/soundcloud-rust-desktop"
#define PayloadName "soundwave-" + AppVersion + "-Windows-x64.zip"
#define PayloadUrl ProjectUrl + "/releases/download/v" + AppVersion + "/" + PayloadName
#define PayloadSha256 "78fb7649f394d0ecf301269aa3eafd389cc3edd018fd94b22577cb5fc3314a5a"
#define PayloadExtractedSize "3073658"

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
    Flags: external download extractarchive ignoreversion

[Icons]
Name: "{userprograms}\soundwave"; Filename: "{app}\soundwave.exe"; WorkingDir: "{app}"
Name: "{userdesktop}\soundwave"; Filename: "{app}\soundwave.exe"; WorkingDir: "{app}"; Tasks: desktopicon

[Run]
Filename: "{app}\soundwave.exe"; Description: "{cm:LaunchProgram,soundwave}"; \
    WorkingDir: "{app}"; Flags: postinstall nowait skipifsilent
