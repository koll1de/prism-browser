[CmdletBinding()]
param([Parameter(Mandatory)][string]$Bundle)
$ErrorActionPreference = 'Stop'
$runtime = (Get-Item -LiteralPath $Bundle).FullName
$temp = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$test = Join-Path $temp ('prism-motion-' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $test
try {
    Get-ChildItem -LiteralPath $runtime -Exclude 'media','debug.log' |
        Copy-Item -Destination $test -Recurse
    $app = Join-Path $test 'resources\app'
    Copy-Item -LiteralPath "$PSScriptRoot\test-motion.cjs" -Destination "$app\main.cjs" -Force
    $process = Start-Process -FilePath "$test\prism.exe" -WorkingDirectory $test -WindowStyle Hidden -PassThru
    if (!$process.WaitForExit(60000)) {
        $process.Kill()
        throw 'Prism motion test did not finish in one minute.'
    }
    $result = if (Test-Path -LiteralPath "$app\motion.txt") { Get-Content -LiteralPath "$app\motion.txt" }
    $result
    if ($process.ExitCode -ne 0 -or $result -notcontains 'PASS') {
        throw "Prism motion test failed (exit $($process.ExitCode))."
    }
} finally {
    $resolved = (Get-Item -LiteralPath $test).FullName
    if ((Split-Path -Parent $resolved) -eq (Get-Item -LiteralPath $temp).FullName.TrimEnd('\') -and
        (Split-Path -Leaf $resolved) -match '^prism-motion-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
