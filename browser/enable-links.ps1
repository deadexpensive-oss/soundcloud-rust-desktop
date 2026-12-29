# Run only from a local Windows build's browser folder next to soundwave.exe.
[CmdletBinding(SupportsShouldProcess=$true)]
param([switch]$Disable)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = [Microsoft.Win32.Registry]::CurrentUser
$player = Join-Path (Split-Path -Parent $PSScriptRoot) 'soundwave.exe'
$chromium = Join-Path $PSScriptRoot 'soundwave-chromium.json'
$firefox = Join-Path $PSScriptRoot 'soundwave-firefox.json'
$scheme = 'Software\Classes\soundwave'
$iconKey = "$scheme\DefaultIcon"
$iconValue = '"' + $player + '",0'
$command = "$scheme\shell\open\command"
$launch = '"' + $player + '" --open "%1"'
$hostKey = 'NativeMessagingHosts\io.github.deadexpensive_oss.soundwave'
$targets = [ordered]@{
  "Software\Google\Chrome\$hostKey" = $chromium
  "Software\Microsoft\Edge\$hostKey" = $chromium
  "Software\Chromium\$hostKey" = $chromium
  "Software\Mozilla\$hostKey" = $firefox
}

function Get-SoundwaveRegistration([string]$Path) {
    $key = $root.OpenSubKey($Path)
    if ($null -eq $key) { return $null }
    try { return [string]$key.GetValue('', '') }
    finally { $key.Dispose() }
}

function Set-SoundwaveRegistration([string]$Path, [string]$Value, [string]$Name = '') {
    $key = $root.CreateSubKey($Path)
    try { $key.SetValue($Name, $Value, [Microsoft.Win32.RegistryValueKind]::String) }
    finally { $key.Dispose() }
}

if ($Disable) {
    if (!$PSCmdlet.ShouldProcess($player, 'Remove soundwave link handlers owned by this copy')) { return }
    foreach ($entry in $targets.GetEnumerator()) {
        if ((Get-SoundwaveRegistration $entry.Key) -eq $entry.Value) {
            $root.DeleteSubKey($entry.Key, $false)
        }
    }
    if ((Get-SoundwaveRegistration $command) -eq $launch) {
        if ((Get-SoundwaveRegistration $iconKey) -eq $iconValue) {
            $root.DeleteSubKey($iconKey, $false)
        }
        $root.DeleteSubKey($command, $false)
        foreach ($path in @("$scheme\shell\open", "$scheme\shell", $scheme)) {
            $key = $root.OpenSubKey($path)
            if (!$key) { break }
            try { $canRemove = $key.SubKeyCount -eq 0 -and
                    ($path -eq $scheme -or $key.ValueCount -eq 0) }
            finally { $key.Dispose() }
            if (!$canRemove) { break }
            $root.DeleteSubKey($path, $false)
        }
    }
    return
}

foreach ($file in @($player, $chromium, $firefox, (Join-Path $PSScriptRoot 'extension\manifest.json'))) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
if ($player.StartsWith('\\')) { throw 'Use a local installation directory.' }
$existing = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey('soundwave')
if ($existing) {
    $existing.Dispose()
    if ((Get-SoundwaveRegistration $command) -ne $launch) {
        throw 'A different application already handles soundwave links.'
    }
}
foreach ($entry in $targets.GetEnumerator()) {
    $old = Get-SoundwaveRegistration $entry.Key
    if ($null -ne $old -and $old -ne $entry.Value) { throw "An existing host uses $($entry.Key)" }
}
if (!$PSCmdlet.ShouldProcess($player, 'Register per-user soundwave links and native messaging hosts')) { return }
Set-SoundwaveRegistration $scheme 'URL:soundwave'
Set-SoundwaveRegistration $scheme '' 'URL Protocol'
Set-SoundwaveRegistration $iconKey $iconValue
Set-SoundwaveRegistration $command $launch
foreach ($entry in $targets.GetEnumerator()) {
    Set-SoundwaveRegistration $entry.Key $entry.Value
}
Write-Output ("Now load the unpacked browser extension from " + (Join-Path $PSScriptRoot 'extension'))
