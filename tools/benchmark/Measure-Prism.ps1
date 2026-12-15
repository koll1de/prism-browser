#requires -Version 7.0
# Default is disk inventory only. -Run opens real, visible test windows.
[CmdletBinding()]
param(
    [switch]$Run,
    [switch]$Ci,
    [ValidateRange(1, 10)][int]$Rounds = 1,
    [string]$PrismExe,
    [string]$BraveExe,
    [string]$FirefoxExe
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'This benchmark requires Windows and PowerShell 7.' }

if ($Ci -and (!$Run -or !$PrismExe -or $env:GITHUB_ACTIONS -cne 'true' -or
    $env:RUNNER_ENVIRONMENT -cne 'github-hosted' -or $env:RUNNER_OS -cne 'Windows' -or
    !$env:RUNNER_TEMP -or !(Test-Path -LiteralPath $env:RUNNER_TEMP -PathType Container))) {
    throw '-Ci requires -Run, -PrismExe and a GitHub-hosted Windows runner.'
}

function Find-Browser([string]$name, [string]$exe, [string[]]$paths) {
    if ($exe) { $paths = @($exe) }
    foreach ($candidate in $paths) {
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            $file = Get-Item -LiteralPath $candidate
            if ($file.Name -ne "$name.exe") { throw "Expected $name.exe" }
            return [pscustomobject]@{
                Browser = $name; Exe = $file.FullName; Dir = $file.DirectoryName
                Version = $file.VersionInfo.FileVersion
            }
        }
    }
    if ($exe) { throw "No file found at $exe" }
    Write-Warning "$name unavailable. No measurements will be reported for it."
}

$apps = @(
    Find-Browser Prism $PrismExe @(
        "$PSScriptRoot\..\..\target\Prism\prism.exe",
        "$HOME\AppData\Local\Programs\Prism\build-6\prism.exe"
    )
    Find-Browser Brave $BraveExe @(
        "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
        "$HOME\AppData\Local\BraveSoftware\Brave-Browser\Application\brave.exe",
        "${env:ProgramFiles(x86)}\BraveSoftware\Brave-Browser\Application\brave.exe"
    )
    Find-Browser Firefox $FirefoxExe @(
        "$env:ProgramFiles\Mozilla Firefox\firefox.exe",
        "${env:ProgramFiles(x86)}\Mozilla Firefox\firefox.exe",
        "$HOME\AppData\Local\Mozilla Firefox\firefox.exe"
    )
)

# File lengths, not allocated disk blocks. Do not count Brave's setup cache or old versions.
function Measure-Installation($app) {
    $files = if ($app.Browser -eq 'Brave') {
        $current = Join-Path $app.Dir $app.Version
        Get-ChildItem -LiteralPath $app.Dir -File
        if (Test-Path -LiteralPath $current -PathType Container) {
            Get-ChildItem -LiteralPath $current -Recurse -File | Where-Object { $_.FullName -notmatch '\\Installer\\' }
        } elseif (Test-Path -LiteralPath "$($app.Dir)\chrome.dll" -PathType Leaf) {
            # Portable builds have a single directory without a version subfolder.
            Get-ChildItem -LiteralPath $app.Dir -Directory | Where-Object Name -ne 'Installer' |
                ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Recurse -File }
        } else { throw 'Brave runtime directory missing.' }
    } else {
        Get-ChildItem -LiteralPath $app.Dir -Recurse -File
    }
    $bytes = ($files | Measure-Object -Property Length -Sum).Sum
    [pscustomobject]@{
        Browser = $app.Browser; Version = $app.Version; ApplicationMiB = [math]::Round($bytes / 1MB, 2)
    }
}
if ($Ci -and $apps.Count -ne 3) { throw 'CI requires Prism, Brave and Firefox.' }
$installations = @($apps | ForEach-Object { Measure-Installation $_ })
$installations | Format-Table -AutoSize
if (!$Run) { return }

# Earlier Prisms ignore the environment override and would write to the real profile.
$prism = $apps | Where-Object Browser -eq 'Prism'
if (!$prism -or !(Test-Path -LiteralPath "$($prism.Dir)\benchmark-v1.txt" -PathType Leaf)) {
    throw 'Live runs require a benchmark-enabled Prism bundle. Build the current source, then supply -PrismExe.'
}
$binary = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes("$($prism.Dir)\prism.dll"))
if (!$binary.Contains('PRISM_BENCHMARK_PROFILE') -or !$binary.Contains('PRISM_BENCHMARK_URL')) {
    throw 'Prism DLL lacks the required isolated profile and URL options. No browser launched.'
}
$binary = $null
if ($apps.Count -lt 2) { throw 'At least two browsers are required.' }
$fixture = Get-Content -Raw -LiteralPath "$PSScriptRoot\fixture.html"

function Read-ProcessCounters {
    Get-CimInstance -ClassName Win32_PerfRawData_PerfProc_Process -Property IDProcess,CreatingProcessID,WorkingSetPrivate,PrivateBytes
}
# Check permissions and private working set support before opening any browser.
$self = Read-ProcessCounters | Where-Object IDProcess -eq $PID
if (!$self.WorkingSetPrivate -or !$self.PrivateBytes) { throw 'Windows process memory counters unavailable.' }

function Measure-ProcessTree([int]$rootId) {
    $counters = @(Read-ProcessCounters)
    if ($rootId -notin $counters.IDProcess) { throw 'The benchmark browser exited before sampling.' }
    $ids = [Collections.Generic.HashSet[int]]::new()
    [void]$ids.Add($rootId)
    do {
        $before = $ids.Count
        foreach ($row in $counters) {
            if ($ids.Contains($row.CreatingProcessID)) { [void]$ids.Add($row.IDProcess) }
        }
    } while ($ids.Count -gt $before)
    $group = @($counters | Where-Object { $ids.Contains($_.IDProcess) })
    if ($group.Count -lt 2) { throw 'Incomplete multiprocess browser sample.' }
    [pscustomobject]@{
        PrivateWorkingSetMiB = (($group | Measure-Object WorkingSetPrivate -Sum).Sum / 1MB)
        PrivateCommitMiB = (($group | Measure-Object PrivateBytes -Sum).Sum / 1MB)
        Processes = $group.Count
    }
}

# Serve the same page from loopback only. No account data, external requests or browser automation.
function Wait-PageReady($server, $watch, $proc) {
    $served = $false
    while ($watch.Elapsed.TotalSeconds -lt 60) {
        if ($proc.HasExited) { throw 'Browser launcher quit before the fixture loaded.' }
        if (!$server.Pending()) { Start-Sleep -Milliseconds 10; continue }
        $client = $server.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 1000
            $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::ASCII)
            $line = $reader.ReadLine()
            while ($reader.ReadLine()) {}
            if ($served -and $line -match '^GET /ready HTTP/') {
                $watch.Stop()
                $body = ''
                $status = '204 No Content'
            } elseif ($line -match '^GET /prism-benchmark HTTP/') {
                $body = $fixture
                $status = '200 OK'
                $served = $true
            } else {
                $body = ''
                $status = '404 Not Found'
            }
            $data = [Text.Encoding]::UTF8.GetBytes($body)
            $header = "HTTP/1.1 $status`r`nConnection: close`r`nContent-Type: text/html; charset=utf-8`r`nCache-Control: no-store`r`nContent-Length: $($data.Length)`r`n`r`n"
            $headerBytes = [Text.Encoding]::ASCII.GetBytes($header)
            $stream.Write($headerBytes, 0, $headerBytes.Length)
            $stream.Write($data, 0, $data.Length)
        } catch [IO.IOException] {
            # Speculative connections can be abandoned before sending a request.
        } finally {
            $client.Dispose()
        }
        if (!$watch.IsRunning) { return $watch.ElapsedMilliseconds }
    }
    throw 'No page-ready signal in 60 seconds. Check first-run prompts and ensure the test window is visible.'
}

function Get-Median([double[]]$values) {
    $ordered = @($values | Sort-Object)
    $middle = [int][math]::Floor($ordered.Count / 2)
    if ($ordered.Count % 2) { return $ordered[$middle] }
    ($ordered[$middle - 1] + $ordered[$middle]) / 2
}

# Firefox's -wait-for-browser may keep the launcher alive while a child owns the window.
# Never close by process name or send anything to an unrelated browser.
function Close-CiTrial($proc, $app) {
    $proc.Refresh()
    $window = $proc
    if (!$proc.MainWindowHandle) {
        $windows = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($proc.Id)" -Property ProcessId |
            ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue } |
            Where-Object { $_.Path -eq $app.Exe -and $_.StartTime -ge $proc.StartTime -and $_.MainWindowHandle })
        if ($windows.Count -ne 1) { throw "No unique test window for $($app.Browser)." }
        $window = $windows[0]
    }
    if ($proc.HasExited -or !$window.CloseMainWindow() -or !$proc.WaitForExit(20000)) {
        throw "$($app.Browser) did not close normally. No process was killed."
    }
}

function Invoke-Trial($app, [int]$round) {
    if (Get-Process -Name $apps.Browser -ErrorAction SilentlyContinue) {
        throw 'Close existing Prism, Brave and Firefox processes first. No user process will be stopped.'
    }
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $name = 'PrismBench-' + [guid]::NewGuid().ToString('N')
    $testDir = Join-Path $temp $name
    $null = New-Item -ItemType Directory -Path $testDir
    $server = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $proc = $null
    try {
        $server.Start()
        $url = "http://127.0.0.1:$($server.LocalEndpoint.Port)/prism-benchmark"
        $info = [Diagnostics.ProcessStartInfo]::new($app.Exe)
        $info.UseShellExecute = $false
        $info.WorkingDirectory = $app.Dir
        switch ($app.Browser) {
            Prism {
                $info.Environment['PRISM_BENCHMARK_PROFILE'] = $testDir
                $info.Environment['PRISM_BENCHMARK_URL'] = $url
            }
            Brave {
                foreach ($arg in @("--user-data-dir=$testDir", '--no-first-run', '--no-default-browser-check', '--disable-background-mode', $url)) {
                    $info.ArgumentList.Add($arg)
                }
            }
            Firefox {
                @(
                    'user_pref("browser.aboutwelcome.enabled", false);'
                    'user_pref("browser.shell.checkDefaultBrowser", false);'
                    'user_pref("browser.startup.homepage_override.mstone", "ignore");'
                    'user_pref("datareporting.policy.dataSubmissionEnabled", false);'
                ) | Set-Content -LiteralPath "$testDir\user.js" -Encoding utf8NoBOM
                foreach ($arg in @('-no-remote', '-new-instance', '-wait-for-browser', '-profile', $testDir, '-url', $url)) {
                    $info.ArgumentList.Add($arg)
                }
            }
        }
        Write-Host "Round $round, $($app.Browser). Leave the test window visible until the prompt."
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $proc = [Diagnostics.Process]::Start($info)
        $ready = Wait-PageReady $server $watch $proc
        $server.Stop()
        Start-Sleep -Seconds 10
        $samples = @(foreach ($i in 1..5) {
            if ($proc.HasExited) { throw 'Browser closed during sampling.' }
            Measure-ProcessTree $proc.Id
            if ($i -lt 5) { Start-Sleep -Seconds 1 }
        })
        $result = [pscustomobject]@{
            Round = $round; Browser = $app.Browser; ReadyMs = $ready
            PrivateWorkingSetMiB = [math]::Round((Get-Median $samples.PrivateWorkingSetMiB), 1)
            PrivateCommitMiB = [math]::Round((Get-Median $samples.PrivateCommitMiB), 1)
            Processes = Get-Median $samples.Processes
        }
        if ($Ci) {
            Close-CiTrial $proc $app
        } else {
            Write-Host "$($app.Browser) measured. Close only its test window to continue."
            $proc.WaitForExit()
        }
        $result
    } finally {
        $server.Stop()
        if ($proc) {
            # Some browser helpers take a moment to release their profile after the window closes.
            if ($proc.HasExited) {
                for ($i = 0; $i -lt 40; $i++) {
                    if (!(Get-Process -Name $app.Browser -ErrorAction SilentlyContinue)) { break }
                    Start-Sleep -Milliseconds 250
                }
            }
            $proc.Dispose()
        }
        $actual = Get-Item -LiteralPath $testDir -Force
        if (!$actual.LinkType -and $actual.FullName -eq (Join-Path $temp $name) -and
            $actual.Name -cmatch '^PrismBench-[a-f0-9]{32}$' -and
            !(Get-Process -Name $app.Browser -ErrorAction SilentlyContinue)) {
            Remove-Item -LiteralPath $actual.FullName -Recurse -Force
        } else {
            Write-Warning "Temporary profile retained at $testDir. Close the test browser before removing it."
        }
    }
}

$trials = @(for ($round = 1; $round -le $Rounds; $round++) {
    for ($i = 0; $i -lt $apps.Count; $i++) {
        Invoke-Trial $apps[($i + $round - 1) % $apps.Count] $round
    }
})
$trials | Format-Table -AutoSize
$medians = @(foreach ($install in $installations) {
    $group = @($trials | Where-Object Browser -eq $install.Browser)
    [pscustomobject]@{
        Browser = $install.Browser; Version = $install.Version; ApplicationMiB = $install.ApplicationMiB
        ReadyMs = Get-Median $group.ReadyMs
        PrivateWorkingSetMiB = Get-Median $group.PrivateWorkingSetMiB
        PrivateCommitMiB = Get-Median $group.PrivateCommitMiB
    }
})
if ($Rounds -gt 1) {
    Write-Host 'Medians across rounds'
    $medians | Format-Table -AutoSize
}
if ($Ci) {
    $report = Join-Path $env:RUNNER_TEMP 'prism-benchmark.json'
    [ordered]@{ rounds = $Rounds; medians = $medians; trials = $trials } |
        ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $report -Encoding utf8NoBOM
    if ($env:GITHUB_STEP_SUMMARY) {
        @(
            '### Browser benchmark'
            "One local tab, fresh profiles, $Rounds round(s). Median values on the Windows runner."
            ''
            '| Browser | File version | Disk (MiB) | Ready (ms) | Private RAM (MiB) | Private commit (MiB) |'
            '| --- | --- | ---: | ---: | ---: | ---: |'
            foreach ($m in $medians) {
                "| $($m.Browser) | $($m.Version) | $($m.ApplicationMiB) | $($m.ReadyMs) | $($m.PrivateWorkingSetMiB) | $($m.PrivateCommitMiB) |"
            }
        ) | Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Encoding utf8NoBOM
    }
}
