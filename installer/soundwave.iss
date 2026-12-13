#define AppVersion "0.12.6"
#define ProjectUrl "https://github.com/deadexpensive-oss/soundcloud-rust-desktop"
#define PayloadName "soundwave-" + AppVersion + "-Windows-x64.zip"
#define PayloadUrl ProjectUrl + "/releases/download/v" + AppVersion + "/" + PayloadName
#define PayloadSha256 "7d96225cbf8d426d6b6b64ccb96e0a564b71fa7337ae91bd5c01566fd7019db6"
#define PayloadExtractedSize "3358756"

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
