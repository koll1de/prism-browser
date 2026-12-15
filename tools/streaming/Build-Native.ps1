#Requires -Version 7.3
[CmdletBinding()]
param([switch]$CheckOnly)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true

# Never use a developer workstation as the implicit fallback for this build.
if ($env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    $env:RUNNER_ARCH -ne 'X64' -or !$IsWindows -or !$env:GITHUB_WORKSPACE -or
    $env:GITHUB_WORKFLOW -ne 'Native streaming (Windows)') {
    throw 'Only run this script on the dedicated Windows x64 GitHub Actions runner.'
}

$root = (Resolve-Path -LiteralPath $env:GITHUB_WORKSPACE).Path
Set-Location -LiteralPath $root
$cefBranch = '8127'
$cefCommit = '8900448'
$cefVersion = '158.0.7'
$chromiumVersion = '158.0.8127.108'
$cefOrigin = 'https://github.com/chromiumembedded/cef.git'
$crateVersion = "158.1.0+$cefVersion"
$lock = Get-Content -LiteralPath 'Cargo.lock' -Raw
foreach ($crate in 'cef', 'cef-dll-sys') {
    $expected = 'name = "' + $crate + '"' + [char]10 + 'version = "' + $crateVersion + '"'
    if (!$lock.Replace("`r", '').Contains($expected)) {
        throw "$crate and the selected browser engine must be updated together."
    }
}

# CEF recommends a short root without whitespace. Keep the working tree on
# the largest fixed NTFS volume on the disposable runner.
$disk = Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' |
    Where-Object { $_.FileSystem -eq 'NTFS' -and $_.DeviceID -match '^[A-Za-z]:$' } |
    Sort-Object FreeSpace -Descending | Select-Object -First 1
if (!$disk -or $disk.FreeSpace -lt 150GB) {
    throw 'This CEF build needs at least 150 GiB free on one remote NTFS volume. Use a runner with more headroom.'
}
$ram = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory
if ($ram -lt 15GB) { throw 'The Windows CEF builder needs at least 16 GB of installed RAM.' }
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -version '[17.13.4,18.0)' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 Microsoft.VisualStudio.Component.VC.ATLMFC -property installationPath
if (!$vs) { throw 'CEF 8127 needs Visual Studio 2022 17.13.4 or newer with C++ and ATL/MFC.' }
$sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10'
foreach ($file in 'Include\10.0.28000.0\um\Windows.h','Lib\10.0.28000.0\um\x64\kernel32.lib','Debuggers\x64\cdb.exe') {
    if (!(Test-Path -LiteralPath (Join-Path $sdk $file) -PathType Leaf)) {
        throw "Install the Windows 10.0.28000.2270 SDK and Debugging Tools on the remote runner. Missing $file"
    }
}
Write-Host "CEF $cefVersion, Chromium $chromiumVersion. Remote disk available $([int]($disk.FreeSpace/1GB)) GiB."
if ($CheckOnly) { return }

$work = Join-Path ($disk.DeviceID + '\') ('pc' + [guid]::NewGuid().ToString('N').Substring(0,8))
$null = New-Item -ItemType Directory -Path $work
$upstream = Join-Path $work 'upstream'
$tree = Join-Path $work 'src'
$bundle = Join-Path $root 'dist\Prism'
if (Test-Path -LiteralPath $bundle) { throw 'Use an empty output folder on a fresh runner.' }
$env:DEPOT_TOOLS_WIN_TOOLCHAIN = '0'
$env:vs2022_install = $vs
$env:GN_DEFINES = 'is_official_build=true use_thin_lto=false chrome_pgo_phase=0 symbol_level=0 proprietary_codecs=true ffmpeg_branding=Chrome'
$env:CEF_USE_GN = '1'
$env:GIT_TERMINAL_PROMPT = '0'

# Resolve the exact revision recorded by the CEF release within its upstream
# maintenance branch. Use that checkout's own build script and compatibility file.
git clone --single-branch --branch $cefBranch $cefOrigin $upstream
$revision = (git -C $upstream rev-parse --verify "$cefCommit^{commit}").Trim()
if ($revision -cnotmatch '^8900448[a-f0-9]{33}$') { throw 'Unexpected CEF source revision.' }
git -C $upstream merge-base --is-ancestor $revision "origin/$cefBranch"
git -C $upstream checkout --detach $revision
$compat = Get-Content -LiteralPath "$upstream\CHROMIUM_BUILD_COMPATIBILITY.txt" -Raw
if (!$compat.Contains("refs/tags/$chromiumVersion")) { throw 'Unexpected Chromium source revision.' }
Write-Host "Building upstream CEF $revision"
$arguments = @(
    "--download-dir=$tree", "--branch=$cefBranch", "--checkout=$revision",
    "--url=$cefOrigin", '--x64-build', '--no-chromium-history',
    '--no-debug-build', '--minimal-distrib-only', '--no-distrib-symbols',
    '--no-distrib-docs', '--no-distrib-archive'
)
python "$upstream\tools\automate\automate-git.py" @arguments

$dist = Join-Path $tree 'chromium\src\cef\binary_distrib'
$package = @(Get-ChildItem -LiteralPath $dist -Directory |
    Where-Object Name -eq "cef_binary_$cefVersion+g$cefCommit+chromium-${chromiumVersion}_windows64_minimal")
if ($package.Count -ne 1) { throw "No unique matching minimal CEF package found in $dist." }
$dir = $package[0].FullName
$release = Join-Path $dir 'Release'
foreach ($part in 'Release\libcef.dll','Release\bootstrap.exe','Release\libcef.lib','Resources\icudtl.dat','Resources\locales','LICENSE.txt') {
    if (!(Test-Path -LiteralPath (Join-Path $dir $part))) { throw "Missing CEF component $part" }
}

# The dox feature skips the stock binary download. Keep the sandbox feature
# enabled, explicitly link the new import library and use its matching loader.
cargo rustc --release --locked -p prism --lib --features dox -- -L "native=$release" -l dylib=libcef
$manifest = cargo metadata --format-version 1 --locked | ConvertFrom-Json
$cef = @($manifest.packages | Where-Object { $_.name -eq 'cef' -and $_.version -eq $crateVersion })
if ($cef.Count -ne 1) { throw 'Could not locate the matching Windows manifest.' }
$exeManifest = Join-Path (Split-Path $cef[0].manifest_path -Parent) 'src\build_util\win\cef-app.exe.manifest'

$null = New-Item -ItemType Directory -Path $bundle
Get-ChildItem -LiteralPath $release -File | Where-Object { $_.Extension -in '.dll','.bin','.json','.dat','.pak' } |
    Copy-Item -Destination $bundle
Get-ChildItem -LiteralPath "$dir\Resources" | Copy-Item -Destination $bundle -Recurse
Copy-Item -LiteralPath "$release\bootstrap.exe" -Destination "$bundle\prism.exe"
Copy-Item -LiteralPath (Join-Path $manifest.target_directory 'release\prism.dll') -Destination $bundle
Copy-Item -LiteralPath $exeManifest -Destination "$bundle\prism.exe.manifest"
Copy-Item -LiteralPath 'ui\Prism.ico' -Destination $bundle
Copy-Item -LiteralPath "$dir\LICENSE.txt" -Destination "$bundle\CEF-LICENSE.txt"
Copy-Item -LiteralPath 'LICENSE' -Destination "$bundle\Prism-LICENSE.txt"
foreach ($folder in @($dir, $release)) {
    Get-ChildItem -LiteralPath $folder -File -Filter '*CREDITS*' | Copy-Item -Destination $bundle -Force
}
"CEF $revision / Chromium $chromiumVersion / Prism $env:GITHUB_SHA" |
    Set-Content -LiteralPath "$bundle\engine.txt" -Encoding utf8
'Isolated profile benchmark v1' | Set-Content -LiteralPath "$bundle\benchmark-v1.txt" -Encoding ascii
