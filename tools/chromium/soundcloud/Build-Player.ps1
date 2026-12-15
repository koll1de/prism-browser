#Requires -Version 7.3
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Bundle,
    [string]$SdkArchive
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::Is64BitProcess) { throw 'Windows x64 is required.' }
$bundleRoot = (Resolve-Path -LiteralPath $Bundle).ProviderPath
$folder = Join-Path $bundleRoot 'soundcloud'
$manifest = Join-Path $bundleRoot 'resources\app\soundcloud-player.json'
if ((Test-Path -LiteralPath $folder) -or (Test-Path -LiteralPath $manifest)) {
    throw 'Build the player into an empty destination.'
}
# Use the supported Windows runtime on the device. Only ship the SDK
# bindings and loader. Never redistribute a CDM or change the web engine.
$version = '1.0.4402.50'
$sha512 = '424rmGU0W+m74G3HM6s+MvPDZa8hGdIsU87vRgVDkzKg67q5Hp2t7quzdEXWqh1KkofUHkcgwHj2dZts1fDR0Q=='
$pin = [Convert]::ToHexString([Convert]::FromBase64String($sha512))
$download = !$SdkArchive
try {
    if ($download) {
        $SdkArchive = Join-Path ([IO.Path]::GetTempPath()) ('Prism-WebView2-' + [guid]::NewGuid().ToString('N') + '.nupkg')
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
        Invoke-WebRequest -Uri $url -OutFile $SdkArchive -TimeoutSec 120 -MaximumRetryCount 2
    }
    if ((Get-FileHash -LiteralPath $SdkArchive -Algorithm SHA512).Hash -cne $pin) {
        throw 'Microsoft WebView2 SDK digest mismatch.'
    }
    $null = [IO.Directory]::CreateDirectory($folder)
    $archive = [IO.Compression.ZipFile]::OpenRead((Resolve-Path -LiteralPath $SdkArchive).ProviderPath)
    try {
        foreach ($entry in @('lib/net462/Microsoft.Web.WebView2.Core.dll',
            'runtimes/win-x64/native/WebView2Loader.dll', 'LICENSE.txt')) {
            $part = $archive.GetEntry($entry)
            [IO.Compression.ZipFileExtensions]::ExtractToFile($part,(Join-Path $folder $part.Name),$false)
        }
    } finally { $archive.Dispose() }
} finally {
    if ($download -and $SdkArchive -and (Test-Path -LiteralPath $SdkArchive)) {
        [IO.File]::Delete($SdkArchive)
    }
}
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $compiler /nologo /target:exe /platform:x64 /checked+ /optimize+ "/out:$folder\PrismSoundCloud.exe" /r:System.Windows.Forms.dll /r:System.Drawing.dll "/r:$folder\Microsoft.Web.WebView2.Core.dll" "/resource:$PSScriptRoot\Widget.html,Widget.html" "$PSScriptRoot\ProtectedPlayer.cs"
if ($LASTEXITCODE) { throw 'SoundCloud player compilation failed.' }
$files = [ordered]@{}
foreach ($name in @('PrismSoundCloud.exe','Microsoft.Web.WebView2.Core.dll','WebView2Loader.dll')) {
    $files[$name] = (Get-FileHash -LiteralPath (Join-Path $folder $name)).Hash.ToLowerInvariant()
}
$files | ConvertTo-Json | Set-Content -LiteralPath $manifest -Encoding utf8 -NoNewline
