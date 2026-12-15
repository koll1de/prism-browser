//! Request a Microsoft Defender scan without elevating the browser. Windows
//! controls cloud protection and sample submission. An inconclusive scan never
//! authorizes publishing or deleting a file.

use std::path::Path;

#[path = "scan_guard.rs"]
mod guard;
pub use guard::Verdict;

pub fn scan_file(path: &Path) -> Verdict {
    guard::scan_with(path, platform_scan)
}

#[cfg(target_os = "windows")]
fn defender() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;
    // Newer Defender versions live under ProgramData\...\Platform\<version>.
    let data = std::env::var_os("ProgramData").map(PathBuf::from)?;
    let platform = data
        .join("Microsoft")
        .join("Windows Defender")
        .join("Platform");
    let newest = std::fs::read_dir(&platform)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path().join("MpCmdRun.exe"))
        .filter(|p| p.exists())
        .max();
    if newest.is_some() {
        return newest;
    }
    let program_files = std::env::var_os("ProgramFiles").map(PathBuf::from)?;
    let classic = program_files.join("Windows Defender").join("MpCmdRun.exe");
    classic.exists().then_some(classic)
}

#[cfg(any(windows, test))]
fn defender_status(code: Option<i32>) -> Verdict {
    // MpCmdRun's generic 2 can mean a scan error OR malware. Never delete
    // or diagnose from that exit code. This invocation uses a custom scan
    // with remediation disabled, so 0 cannot reflect successful cleanup.
    match code {
        Some(0) => Verdict::Clean,
        _ => Verdict::Unscanned,
    }
}

#[cfg(target_os = "windows")]
fn platform_scan(path: &Path) -> Verdict {
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;
    use std::time::{Duration, Instant};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Some(tool) = defender() else {
        return Verdict::Unscanned;
    };
    let Ok(mut child) = std::process::Command::new(tool)
        .args(["-Scan", "-ScanType", "3", "-DisableRemediation", "-File"])
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    else {
        return Verdict::Unscanned;
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return defender_status(status.code()),
            Ok(None) if started.elapsed() < Duration::from_secs(180) => {
                std::thread::sleep(Duration::from_millis(100));
            }
            _ => {
                if child.kill().is_ok() {
                    let _ = child.wait();
                }
                return Verdict::Unscanned;
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
fn platform_scan(_path: &Path) -> Verdict {
    Verdict::Unscanned
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_errors_are_inconclusive() {
        assert_eq!(defender_status(Some(0)), Verdict::Clean);
        for code in [None, Some(2), Some(1), Some(-1)] {
            assert_eq!(defender_status(code), Verdict::Unscanned);
        }
    }
}
