#Requires -Version 5.1
# Run from the extracted Prism kit. This script never runs an app or installer.
[CmdletBinding()]
param()

function New-PrismRuntime([string]$Destination) {
    # GitHub Actions and the portable kit use the very same archive and pin.
    $version = '45.7.0'
    $pin = '911cf1d9f6f0af55971f53a3e316b5c22706eaba6c54095f976446932c3cfd82'
    $asset = "electron-v$version-win32-x64.zip"
    $release = "https://github.com/electron/electron/releases/download/v$version"
    if (Test-Path -LiteralPath $Destination) { throw "Already exists $Destination" }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('prism-runtime-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $temp
    $checksums = Join-Path $temp 'SHASUMS256.txt'
    $archive = Join-Path $temp $asset
    $protocols = [Net.ServicePointManager]::SecurityProtocol
    try {
        $request = @{ UseBasicParsing = $true; TimeoutSec = 600 }
        if ($PSVersionTable.PSVersion.Major -ge 7) {
            $request.MaximumRetryCount = 3
            $request.RetryIntervalSec = 5
        } else {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        }
        Write-Host "Checking the official Electron $version release..."
        Invoke-WebRequest -Uri "$release/SHASUMS256.txt" -OutFile $checksums @request
        $pattern = '^([0-9a-f]{64})\s+\*?' + [regex]::Escape($asset) + '$'
        $entries = @(Select-String -LiteralPath $checksums -Pattern $pattern)
        if ($entries.Count -ne 1 -or $entries[0].Matches[0].Groups[1].Value -ne $pin) {
            throw "Release manifest does not confirm the pinned digest for $asset."
        }
        Write-Host "Downloading $asset from github.com/electron/electron..."
        Invoke-WebRequest -Uri "$release/$asset" -OutFile $archive @request
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $pin) {
            throw "Archive digest mismatch for $asset."
        }
        $null = New-Item -ItemType Directory -Path $Destination
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $Destination)
        if ((Get-Content -LiteralPath "$Destination\version" -Raw).Trim() -ne $version) {
            throw 'Unexpected Electron runtime version.'
        }
        # Preserve Electron and Chromium license notices alongside the runtime.
        Rename-Item -LiteralPath "$Destination\electron.exe" -NewName 'prism.exe'
        Remove-Item -LiteralPath "$Destination\resources\default_app.asar"
        return "Electron $version / $asset SHA-256 $pin"
    } finally {
        if ($PSVersionTable.PSVersion.Major -lt 7) { [Net.ServicePointManager]::SecurityProtocol = $protocols }
        [IO.File]::Delete($archive)
        [IO.File]::Delete($checksums)
        [IO.Directory]::Delete($temp, $false)
    }
}

# Select only the Prism application and helpers. Never copy a runtime, a user
# profile or arbitrary sibling files into the portable application.
function Copy-PrismPayload([string]$Source, [string]$Destination) {
    $paths = @('prism-core.exe', 'Prism.ico', 'Prism-LICENSE.txt', 'engine.txt', 'benchmark-v1.txt',
        'media\yt-dlp.exe', 'media\ffmpeg.exe', 'media\ffprobe.exe', 'media\deno.exe', 'media\NOTICES.txt')
    $paths += @('soundcloud\PrismSoundCloud.exe', 'soundcloud\Microsoft.Web.WebView2.Core.dll',
        'soundcloud\WebView2Loader.dll', 'soundcloud\LICENSE.txt')
    foreach ($folder in 'resources', 'resources\app', 'media', 'media\licenses', 'soundcloud') {
        $item = Get-Item -LiteralPath (Join-Path $Source $folder) -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Expected an ordinary folder at $folder."
        }
    }
    # The native player has a fixed file list. Do not copy any extra binaries.
    $null = [IO.Directory]::CreateDirectory((Join-Path $Destination 'soundcloud'))
    foreach ($folder in 'resources\app', 'media\licenses') {
        $null = [IO.Directory]::CreateDirectory((Join-Path $Destination $folder))
        foreach ($file in Get-ChildItem -LiteralPath (Join-Path $Source $folder) -File -Force) {
            if ($file.Name -notmatch '^[a-z0-9_-][a-z0-9_.-]*\.(cjs|js|json|html|txt|md)$') {
                throw "Unexpected kit component $($file.Name)."
            }
            $paths += "$folder\$($file.Name)"
        }
    }
    foreach ($path in $paths) {
        $sourceFile = Get-Item -LiteralPath (Join-Path $Source $path) -Force
        if ($sourceFile.PSIsContainer -or ($sourceFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unexpected component $path."
        }
        [IO.File]::Copy($sourceFile.FullName, (Join-Path $Destination $path), $false)
    }
}

# The manifest is compared as data. None of its contents become paths or commands.
function Get-PrismManifest([string]$Root) {
    [string[]]$entries = foreach ($part in Get-ChildItem -LiteralPath $Root -File -Recurse -Force) {
        $relative = $part.FullName.Substring($Root.Length + 1)
        $hash = (Get-FileHash -LiteralPath $part.FullName -Algorithm SHA256).Hash
        "$hash  $relative"
    }
    [Array]::Sort($entries, [StringComparer]::Ordinal)
    return ($entries -join [char]10)
}

# package.ps1 imports the same helpers for CI. Running this file from a kit
# instead reconstructs the tested bundle without Cargo, npm or administrator rights.
if ($MyInvocation.InvocationName -eq '.') { return }
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if ($env:OS -ne 'Windows_NT' -or ![Environment]::Is64BitOperatingSystem) {
    throw 'This Prism kit requires Windows x64.'
}
$kit = Get-Item -LiteralPath $PSScriptRoot -Force
if (!$kit.Parent -or $kit.FullName -notmatch '^[A-Za-z]:\\') { throw 'Extract the kit to a local folder first.' }
for ($item = $kit; $null -ne $item; $item = $item.Parent) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked folder $($item.FullName) is unsupported." }
}
$parent = $kit.Parent.FullName
$output = Join-Path $parent 'Prism-Portable'
if (Test-Path -LiteralPath $output) { throw "Existing folder left untouched. Extract the kit elsewhere and retry. $output" }
$manifest = Get-Item -LiteralPath (Join-Path $kit.FullName 'Prism.sha256') -Force
if ($manifest.PSIsContainer -or ($manifest.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    $manifest.Length -lt 64 -or $manifest.Length -gt 1MB) { throw 'Invalid kit manifest.' }
$expected = (Get-Content -LiteralPath $manifest.FullName -Raw -Encoding UTF8).TrimEnd()
$stage = Join-Path $parent ('Prism-preparing-' + [guid]::NewGuid().ToString('N'))
$null = New-PrismRuntime $stage
Copy-PrismPayload -Source $kit.FullName -Destination $stage
Write-Host 'Comparing every file with the tested build...'
if ((Get-PrismManifest $stage) -cne $expected) { throw "Verification failed. Do not run any files in $stage." }
$folder = Get-Item -LiteralPath $stage -Force
if ($folder.Parent.FullName -ne $parent -or $folder.FullName -ne $stage -or
    ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
    (Resolve-Path -LiteralPath $stage).Path -ne $stage -or (Test-Path -LiteralPath $output)) {
    throw 'Unexpected portable application path.'
}
Rename-Item -LiteralPath $stage -NewName 'Prism-Portable'
Write-Host "Prism is ready at $output\prism.exe"
