# Registers the UltraViewer native helper with Chrome, Edge and Brave for the current user.
# Usage: powershell -ExecutionPolicy Bypass -File install-windows.ps1 [-ExtensionId ID] [-Jar PATH] [-Uninstall]
param(
    [string]$ExtensionId = "bepdcfdihodbecakhacnaephmieaimba",
    [string]$Jar = (Join-Path $PSScriptRoot "..\target\native-host-1.0.0-SNAPSHOT-standalone.jar"),
    [switch]$Uninstall
)
$ErrorActionPreference = "Stop"

$HostName = "com.cleanroom.remotedesktop.helper"
$InstallDir = Join-Path $env:LOCALAPPDATA "UltraViewerHelper"
$RegistryRoots = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName"
)

if ($Uninstall) {
    foreach ($key in $RegistryRoots) { if (Test-Path $key) { Remove-Item $key -Force } }
    if (Test-Path $InstallDir) { Remove-Item $InstallDir -Recurse -Force }
    Write-Host "UltraViewer helper removed."
    exit 0
}

if (-not (Test-Path $Jar)) {
    throw "Helper jar not found at $Jar. Build it first: mvn -pl native-host -am package -DskipTests"
}

$Java = if ($env:JAVA_HOME) { Join-Path $env:JAVA_HOME "bin\java.exe" } else { (Get-Command java.exe -ErrorAction SilentlyContinue).Source }
if (-not $Java -or -not (Test-Path $Java)) { throw "Java 21+ is required (set JAVA_HOME or put java on PATH)." }

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
Copy-Item $Jar (Join-Path $InstallDir "ultraviewer-helper.jar") -Force

$Launcher = Join-Path $InstallDir "ultraviewer-helper.bat"
@"
@echo off
"$Java" -jar "$InstallDir\ultraviewer-helper.jar" %* 2>>"$InstallDir\helper.log"
"@ | Set-Content -Path $Launcher -Encoding ASCII

$ManifestPath = Join-Path $InstallDir "$HostName.json"
@{
    name = $HostName
    description = "UltraViewer browser extension native helper"
    path = $Launcher
    type = "stdio"
    allowed_origins = @("chrome-extension://$ExtensionId/")
} | ConvertTo-Json | Set-Content -Path $ManifestPath -Encoding UTF8

foreach ($key in $RegistryRoots) {
    New-Item -Path $key -Force | Out-Null
    Set-ItemProperty -Path $key -Name "(Default)" -Value $ManifestPath
}

Write-Host "UltraViewer helper installed to $InstallDir for extension $ExtensionId."
