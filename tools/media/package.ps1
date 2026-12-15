#Requires -Version 7.3
# Package the Windows x64 helpers on the CI runner. Never invoke an installer.
[CmdletBinding()]
param([string]$Bundle = 'dist/Prism')

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$destination = Join-Path (Resolve-Path -LiteralPath $Bundle).Path 'media'
if (Test-Path -LiteralPath $destination) { throw "Media folder already exists: $destination" }

# GitHub-hosted runners discard the workspace and scratch directory after the job.
$scratch = [System.IO.Directory]::CreateTempSubdirectory('prism-media-').FullName
$stage = Join-Path $scratch 'media'
$notices = Join-Path $stage 'licenses'
$null = New-Item -ItemType Directory -Path $notices -Force

function Get-VerifiedPackage([uri]$Uri, [string]$Sha256) {
    $file = Join-Path $scratch ([System.IO.Path]::GetFileName($Uri.AbsolutePath))
    Write-Host "Fetching $Uri"
    Invoke-WebRequest -Uri $Uri -OutFile $file -MaximumRetryCount 3 -RetryIntervalSec 5
    $digest = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash
    if ($digest -ne $Sha256) { throw "SHA-256 mismatch for $Uri (received $digest)" }
    return $file
}

function Copy-PackageEntries([string]$Path, [hashtable]$Files) {
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try {
        # Only write explicitly named files. Never trust paths from a ZIP entry.
        foreach ($name in $Files.Keys) {
            $entries = @($zip.Entries | Where-Object Name -EQ $name)
            if ($entries.Count -ne 1 -or $entries[0].Length -eq 0) {
                throw "Expected one non-empty $name in $Path"
            }
            $outputFile = Join-Path $stage $Files[$name]
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], $outputFile)
        }
    } finally {
        $zip.Dispose()
    }
}

# The SHA-256 pins come from GitHub release asset digests (yt-dlp and Gyan)
# and Deno's .zip.sha256sum as recorded in Scoop Main's deno.json for 2.9.9.
# Update the pins, source revisions and NOTICES.txt together on upgrades.
$yt = Get-VerifiedPackage 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp.exe' 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5'
$ffmpeg = Get-VerifiedPackage 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip' 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
$deno = Get-VerifiedPackage 'https://github.com/denoland/deno/releases/download/v2.9.9/deno-x86_64-pc-windows-msvc.zip' 'efdeb5d780faba02b4af2dddaaae6b360c188f97f0e43774df56e0240b7aeade'

Copy-Item -LiteralPath $yt -Destination $stage
Copy-PackageEntries $ffmpeg @{
    'ffmpeg.exe'  = 'ffmpeg.exe'
    'ffprobe.exe' = 'ffprobe.exe'
    'LICENSE'     = 'licenses/FFmpeg-LICENSE.txt'
    'README.txt'  = 'licenses/FFmpeg-README.txt'
}
Copy-PackageEntries $deno @{ 'deno.exe' = 'deno.exe' }

# Fetch only license text from the source commits of the pinned releases.
$ytSource = 'https://raw.githubusercontent.com/yt-dlp/yt-dlp/8e2116f51251506f0f041f089695a375b528ed4b'
$denoSource = 'https://raw.githubusercontent.com/denoland/deno/2dd4b99cebf52880ce1a8549fb4bdb2b5850335f'
$licenses = @{
    'yt-dlp-LICENSE.txt' = "$ytSource/LICENSE"
    'yt-dlp-THIRD_PARTY_LICENSES.txt' = "$ytSource/THIRD_PARTY_LICENSES.txt"
    'Deno-LICENSE.md' = "$denoSource/LICENSE.md"
}
foreach ($name in $licenses.Keys) {
    $path = Join-Path $notices $name
    Invoke-WebRequest -Uri $licenses[$name] -OutFile $path -MaximumRetryCount 3 -RetryIntervalSec 5
    if ((Get-Item -LiteralPath $path).Length -eq 0) { throw "Empty license file: $name" }
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'NOTICES.txt') -Destination $stage
Copy-Item -LiteralPath $stage -Destination $destination -Recurse
