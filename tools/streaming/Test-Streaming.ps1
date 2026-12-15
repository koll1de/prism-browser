#requires -Version 7.3
# CI only. Feed the installed browser a loopback page with two incomplete
# synthetic streams. The server never sends the second half of either file.
[CmdletBinding()]
param([string]$Bundle = 'dist/Prism', [switch]$ExpectNative, [switch]$Chromium)
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or $env:GITHUB_ACTIONS -cne 'true' -or $env:RUNNER_OS -cne 'Windows') {
    throw 'This check requires a Windows GitHub Actions runner.'
}
$dir = (Resolve-Path -LiteralPath $Bundle).ProviderPath
$exe = Join-Path $dir 'prism.exe'
$ffmpeg = Join-Path $dir 'media\ffmpeg.exe'
foreach ($file in @($exe, $ffmpeg, "$dir\benchmark-v1.txt")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
if ($Chromium) {
    $hostScript = Get-Content -Raw -LiteralPath "$dir\resources\app\main.cjs"
    if (!$ExpectNative -or !$hostScript.Contains('PRISM_BENCHMARK_PROFILE') -or
        !$hostScript.Contains('PRISM_BENCHMARK_URL') -or !(Test-Path -LiteralPath "$dir\prism-core.exe" -PathType Leaf)) {
        throw 'Missing isolated Chromium host, required playback gate or Rust companion.'
    }
} else {
    $dll = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes("$dir\prism.dll"))
    if (!$dll.Contains('PRISM_BENCHMARK_PROFILE') -or !$dll.Contains('PRISM_BENCHMARK_URL')) {
        throw 'This version of Prism does not support isolated test profiles.'
    }
    $dll = $null
}
$token = [guid]::NewGuid().ToString('N')
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
if ($Chromium) {
    # Win32, Node and Rust can pick different temp roots or 8.3 aliases.
    # Use one absolute directory owned by this Actions job for all three.
    $temp = (Get-Item -LiteralPath $env:RUNNER_TEMP -Force).FullName
}
$profilePath = Join-Path $temp "PrismBench-$token"
$mediaPath = Join-Path $temp "PrismMedia-$token"
$page = (Get-Content -Raw -LiteralPath "$PSScriptRoot\fixture.html").Replace('__TOKEN__', $token)
$clips = @{}
$results = @{}
$connections = [Collections.Generic.List[Net.Sockets.TcpClient]]::new()
$server = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$proc = $null

function Send-Fixture([Net.Sockets.TcpClient]$Client) {
    $keep = $false
    try {
        $stream = $Client.GetStream()
        $stream.ReadTimeout = 400
        $stream.WriteTimeout = 2000
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::ASCII, $false, 1024, $true)
        $line = $reader.ReadLine()
        if (!$line) { return }
        $hostOK = $false
        while ($header = $reader.ReadLine()) {
            if ($header -eq "Host: 127.0.0.1:$port") { $hostOK = $true }
        }
        if (!$hostOK) { return }
        $status = '200 OK'
        $mime = 'text/html; charset=utf-8'
        [byte[]]$body = @()
        if ($line -match '^GET /prism-benchmark HTTP/') {
            Write-Host 'Prism requested the loopback page.'
            $body = [Text.Encoding]::UTF8.GetBytes($page)
        } elseif ($line -match "^GET /$token/clip\.(webm|mp4) HTTP/") {
            $ext = $Matches[1]
            Write-Host "Serving half of the $ext stream."
            $mime = "video/$ext"
            $body = $clips[$ext]
        } elseif ($line -match "^GET /$token/(webm|mp4)/(playing|unsupported|error|timeout)/(\d+)/(-?\d+)/(-?\d+)/([01]) HTTP/") {
            $results[$Matches[1]] = [pscustomobject]@{
                Codec = $Matches[1]; State = $Matches[2]; Frames = [int]$Matches[3]
                FirstFrameMs = [int]$Matches[4]; AudioBytes = [long]$Matches[5]; Advertised = [int]$Matches[6]
            }
        } else { $status = '404 Not Found' }
        # Deliberately ignore Range as a non-seekable origin would.
        $headers = @("HTTP/1.1 $status", "Content-Type: $mime", "Content-Length: $($body.Length)",
            'Cache-Control: no-store', 'Accept-Ranges: none', 'Connection: close',
            "Content-Security-Policy: default-src 'self'; script-src 'unsafe-inline'", '', '') -join "`r`n"
        $bytes = [Text.Encoding]::ASCII.GetBytes($headers)
        $stream.Write($bytes, 0, $bytes.Length)
        if ($mime.StartsWith('video/')) {
            if ($connections.Count -ge 16) { throw 'Excessive requests for incomplete streams.' }
            $stream.Write($body, 0, [int]($body.Length / 2))
            $connections.Add($Client)
            $keep = $true
        } elseif ($body.Length) { $stream.Write($body, 0, $body.Length) }
    } catch [IO.IOException] {
        # Chromium occasionally abandons a speculative connection.
    } finally { if (!$keep) { $Client.Dispose() } }
}

$owned = @()
try {
    foreach ($path in @($mediaPath, $profilePath)) {
        $null = New-Item -ItemType Directory -Path $path
        $owned += $path
    }
    $inputs = @('-nostdin', '-v', 'error', '-n', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=24:d=12',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
        '-pix_fmt', 'yuv420p', '-g', '24', '-threads', '2')
    & $ffmpeg @inputs -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -c:a libopus -live 1 "$mediaPath\clip.webm"
    if ($LASTEXITCODE) { throw 'WebM fixture generation failed.' }
    & $ffmpeg @inputs -c:v libx264 -preset ultrafast -profile:v baseline -level:v 3.0 -c:a aac -movflags +faststart "$mediaPath\clip.mp4"
    if ($LASTEXITCODE) { throw 'MP4 fixture generation failed.' }
    foreach ($ext in 'webm','mp4') { $clips[$ext] = [IO.File]::ReadAllBytes("$mediaPath\clip.$ext") }

    $server.Start()
    $port = $server.LocalEndpoint.Port
    $start = [Diagnostics.ProcessStartInfo]::new($exe)
    $start.UseShellExecute = $false
    $start.RedirectStandardError = $Chromium.IsPresent
    if ($Chromium) {
        $start.Environment['ELECTRON_ENABLE_LOGGING'] = '1'
        foreach ($name in 'TEMP','TMP','TMPDIR') { $start.Environment[$name] = $temp }
    }
    $start.WorkingDirectory = $dir
    $start.Environment['PRISM_BENCHMARK_PROFILE'] = $profilePath
    $start.Environment['PRISM_BENCHMARK_URL'] = "http://127.0.0.1:$port/prism-benchmark"
    $start.Arguments = '--no-proxy-server --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" --dns-over-https-mode=off --disable-background-networking --disable-backgrounding-occluded-windows'
    $proc = [Diagnostics.Process]::Start($start)
    if ($Chromium) { $diagnostics = $proc.StandardError.ReadToEndAsync() }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($results.Count -lt 2 -and $watch.Elapsed.TotalSeconds -lt 80) {
        if ($proc.HasExited) { throw "Prism quit before the test completed (exit $($proc.ExitCode))." }
        if ($server.Pending()) { Send-Fixture ($server.AcceptTcpClient()) }
        else { Start-Sleep -Milliseconds 10 }
    }
    $results.Values | Format-Table -AutoSize
    if ($results.Count -ne 2) { throw 'No complete report from the in-page player.' }
    if ($env:GITHUB_STEP_SUMMARY) {
        $summary = @(
            '### In-page playback with only half the file available'
            ''
            '| File | Result | First frame (ms) | Frames | Decoded audio bytes |'
            '| --- | --- | ---: | ---: | ---: |'
            foreach ($ext in 'webm','mp4') {
                $row = $results[$ext]
                $first = if ($row.FirstFrameMs -ge 0) { $row.FirstFrameMs } else { 'n/a' }
                $audio = if ($row.AudioBytes -ge 0) { $row.AudioBytes } else { 'unavailable' }
                "| $ext | $($row.State) | $first | $($row.Frames) | $audio |"
            }
            ''
            'Synthetic video over loopback. Timing excludes site and network latency.'
        )
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $summary -Encoding utf8
    }
    if ($results.webm.State -ne 'playing') { throw 'The WebM control did not play.' }
    if ($results.mp4.State -ne 'playing' -or !$results.mp4.Advertised -or $results.mp4.AudioBytes -le 0) {
        $message = 'Native H.264/AAC streaming was not demonstrated.'
        if ($ExpectNative) { throw $message }
        Write-Warning $message
    }
} finally {
    $server.Stop()
    foreach ($client in $connections) { $client.Dispose() }
    $normal = $true
    if ($proc) {
        $proc.Refresh()
        $normal = !$proc.HasExited -and $proc.CloseMainWindow() -and $proc.WaitForExit(20000) -and $proc.ExitCode -eq 0
        if ($Chromium) {
            if (!$proc.HasExited) {
                Write-Host "Test window at timeout $($proc.MainWindowTitle)"
                # This handle is the isolated app launched above on the CI runner.
                $proc.Kill($true)
                $null = $proc.WaitForExit(5000)
            }
            if ($diagnostics -and $diagnostics.Wait(3000)) {
                $diagnostics.Result -split '\r?\n' | Where-Object { $_ -match '^\[Prism test\]|^\s+at |FATAL|[Ee]rror:' } |
                    Select-Object -Last 25 | ForEach-Object { Write-Host ("Browser | " + $_.Substring(0, [Math]::Min(300,$_.Length))) }
            }
        }
        $proc.Dispose()
    }
    if ($normal) {
        foreach ($path in $owned) {
            $item = Get-Item -LiteralPath $path
            if ($item.FullName -eq $path -and $item.Parent.FullName -eq $temp.TrimEnd('\') -and !$item.LinkType) {
                Remove-Item -LiteralPath $item.FullName -Recurse -Force
            }
        }
    } else { Write-Error 'The isolated Prism process did not close normally.' -ErrorAction Continue }
}
if (!$normal) { throw 'Prism exit check failed.' }
