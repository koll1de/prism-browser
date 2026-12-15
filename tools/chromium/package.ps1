#Requires -Version 7.3
[CmdletBinding()]
param([switch]$MakeKit)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PSNativeCommandUseErrorActionPreference = $true

if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_OS -cne 'Windows' -or $env:RUNNER_ARCH -cne 'X64' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or !$env:GITHUB_WORKSPACE) {
    throw 'Package this build only on a GitHub-hosted Windows x64 runner.'
}

Set-Location -LiteralPath $env:GITHUB_WORKSPACE
. "$PSScriptRoot\Prepare-Prism.ps1"
$bundle = Join-Path $env:GITHUB_WORKSPACE 'dist\Prism'
if ($MakeKit) {
    $kit = Join-Path $env:GITHUB_WORKSPACE 'dist\Prism-kit'
    $null = New-Item -Path $kit -ItemType Directory
    Copy-PrismPayload -Source $bundle -Destination $kit
    Copy-Item -LiteralPath "$PSScriptRoot\Prepare-Prism.ps1" -Destination $kit
    Get-PrismManifest $bundle | Set-Content -LiteralPath "$kit\Prism.sha256" -Encoding utf8 -NoNewline
    return
}
if (Test-Path -LiteralPath $bundle) { throw 'Refusing to overwrite an existing Prism bundle.' }
$core = (Get-Item -LiteralPath 'target/release/prism-core.exe').FullName
# The build step resolves OUT_DIR from Cargo's build-script-executed event.
# Cargo's internal directory names can change across versions and targets.
$shell = Get-Item -LiteralPath 'target/release/prism-shell.html'
if ($shell.PSIsContainer -or $shell.Length -eq 0) { throw 'Missing generated Prism interface.' }

$runtime = New-PrismRuntime $bundle
Copy-Item -LiteralPath $core -Destination $bundle
Copy-Item -LiteralPath 'ui\Prism.ico' -Destination $bundle
Copy-Item -LiteralPath 'LICENSE' -Destination "$bundle\Prism-LICENSE.txt"
$app = Join-Path $bundle 'resources\app'
Copy-Item -LiteralPath "$PSScriptRoot\app" -Destination $app -Recurse
node tools/chromium/prepare.cjs $shell.FullName dist/Prism/resources/app
& "$PSScriptRoot\soundcloud\Build-Player.ps1" -Bundle $bundle

foreach ($name in @(
    'prism.exe', 'prism-core.exe', 'Prism.ico', 'ffmpeg.dll', 'resources.pak',
    'icudtl.dat', 'locales\en-US.pak', 'LICENSE', 'LICENSES.chromium.html',
    'resources\app\package.json', 'resources\app\shell.html', 'resources\app\probes.json',
    'resources\app\player.html', 'resources\app\player-preload.cjs', 'resources\app\player-window.cjs',
    'resources\app\soundcloud-player.json', 'soundcloud\PrismSoundCloud.exe',
    'soundcloud\Microsoft.Web.WebView2.Core.dll','soundcloud\WebView2Loader.dll', 'soundcloud\LICENSE.txt'
)) {
    $part = Get-Item -LiteralPath (Join-Path $bundle $name)
    if ($part.PSIsContainer -or $part.Length -eq 0) { throw "Missing or empty file $name." }
}
'Isolated profile benchmark v1' | Set-Content -LiteralPath "$bundle\benchmark-v1.txt" -Encoding ascii
"Prism $env:GITHUB_SHA / $runtime" |
    Set-Content -LiteralPath "$bundle\engine.txt" -Encoding ascii
