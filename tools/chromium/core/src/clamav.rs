//! Portable offline scanner. The trusted launcher checks the pinned runtime
//! before starting the helper. This build never loads the Defender module.

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

#[path = "../../../../crates/prism/src/scan_guard.rs"]
mod guard;
pub use guard::Verdict;

const MAX_FILE: u64 = 1800 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(14 * 86400);
// Each standalone scanner loads a full signature database into memory.
static SCANNER: Mutex<()> = Mutex::new(());

pub fn scan_file(path: &Path) -> Verdict {
    let verified = std::env::var_os("PRISM_OFFLINE_AV_VERIFIED");
    let Some(root) = std::env::current_exe()
        .ok()
        .and_then(|exe| scanner_root(&exe, verified.as_deref()))
    else {
        return Verdict::Unscanned;
    };
    guarded_scan(path, &root)
}

fn scanner_root(exe: &Path, verified: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    if verified != Some(std::ffi::OsStr::new("1")) || !exe.is_absolute() {
        return None;
    }
    Some(exe.parent()?.parent()?.join("offline-av"))
}

fn plain(path: &Path, directory: bool) -> bool {
    let Ok(meta) = path.symlink_metadata() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return false; // FILE_ATTRIBUTE_REPARSE_POINT, including junctions
        }
    }
    if directory {
        meta.is_dir()
    } else {
        meta.is_file() && meta.len() > 0
    }
}

fn fresh_daily(path: &Path, now: SystemTime) -> Option<()> {
    // Both CVD and incrementally updated CLD carry the original build epoch.
    // Copying an old file must not reset its freshness window.
    let mut header = [0; 512];
    fs::File::open(path).ok()?.read_exact(&mut header).ok()?;
    let mut fields = std::str::from_utf8(&header).ok()?.split(':');
    if fields.next()? != "ClamAV-VDB" {
        return None;
    }
    let epoch = fields.nth(7)?.trim_end_matches([' ', '\0']).parse().ok()?;
    let built = SystemTime::UNIX_EPOCH.checked_add(Duration::from_secs(epoch))?;
    (now.duration_since(built).ok()? <= MAX_AGE).then_some(())
}

fn ready(root: &Path, now: SystemTime) -> Option<()> {
    let db = root.join("db");
    if !root.is_absolute()
        || !plain(root, true)
        || !plain(&root.join("clamscan.exe"), false)
        || !plain(&db, true)
    {
        return None;
    }
    for name in ["main", "daily", "bytecode"] {
        let cvd = db.join(format!("{name}.cvd"));
        let cld = db.join(format!("{name}.cld"));
        let path = match (cvd.try_exists().ok()?, cld.try_exists().ok()?) {
            (true, false) => cvd,
            (false, true) => cld,
            _ => return None,
        };
        if !plain(&path, false) {
            return None;
        }
        if name == "daily" {
            fresh_daily(&path, now)?;
        }
    }
    Some(())
}

fn guarded_scan(path: &Path, root: &Path) -> Verdict {
    let Ok(_slot) = SCANNER.lock() else {
        return Verdict::Unscanned;
    };
    guard::scan_with(path, |path| {
        if !path.is_absolute()
            || !path
                .metadata()
                .is_ok_and(|m| (1..=MAX_FILE).contains(&m.len()))
            || ready(root, SystemTime::now()).is_none()
        {
            return Verdict::Unscanned;
        }
        run(root, path)
    })
}

#[cfg(windows)]
fn run(root: &Path, path: &Path) -> Verdict {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::Instant;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // The file path is the absolute staging path, never a site-supplied name.
    // Only the scanner is invoked. No service, updater or submission program.
    let Ok(mut child) = Command::new(root.join("clamscan.exe"))
        .current_dir(root)
        .env_remove("CVD_CERTS_DIR")
        .env_remove("LD_LIBRARY_PATH")
        .args([
            "--stdout",
            "--no-summary",
            "--official-db-only=yes",
            "--fail-if-cvd-older-than=14",
            "--alert-exceeds-max=yes",
            "--alert-encrypted=yes",
            "--max-filesize=1800M",
            "--max-scansize=2047M",
            // Kill the child before ClamAV can time out and assume clean.
            "--max-scantime=300000",
            "-d",
        ])
        .arg(root.join("db"))
        .arg(path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    else {
        return Verdict::Unscanned;
    };
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => {
                return match child.wait_with_output() {
                    Ok(output) if output.stderr.is_empty() => {
                        verdict(output.status.code(), &output.stdout)
                    }
                    _ => Verdict::Unscanned,
                };
            }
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

#[cfg(not(windows))]
fn run(_root: &Path, _path: &Path) -> Verdict {
    Verdict::Unscanned
}

#[cfg(any(windows, test))]
fn verdict(code: Option<i32>, stdout: &[u8]) -> Verdict {
    // Require one explicit file result. An exit code alone can mean skipped.
    let text = String::from_utf8_lossy(stdout);
    let mut lines = text.lines();
    let Some((_, result)) = lines.next().and_then(|line| line.rsplit_once(": ")) else {
        return Verdict::Unscanned;
    };
    if lines.next().is_some() {
        return Verdict::Unscanned;
    }
    match (code, result) {
        (Some(0), "OK") => Verdict::Clean,
        (Some(1), sig)
            if sig.ends_with(" FOUND")
                && !sig.starts_with("Heuristics.Limits.")
                && !sig.starts_with("Heuristics.Encrypted.") =>
        {
            Verdict::Threat
        }
        _ => Verdict::Unscanned,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::hash::{BuildHasher, RandomState};

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!(
            "prism-clamav-{:016x}",
            RandomState::new().hash_one(std::process::id())
        ))
    }

    #[test]
    fn accepts_only_the_launcher_signal_and_the_install_sibling() {
        let parent = temp();
        let exe = parent.join("current").join("prism-core.exe");
        for flag in [None, Some("true"), Some("0"), Some("1 ")] {
            assert!(scanner_root(&exe, flag.map(std::ffi::OsStr::new)).is_none());
        }
        let ok = Some(std::ffi::OsStr::new("1"));
        assert_eq!(scanner_root(&exe, ok), Some(parent.join("offline-av")));
        assert!(scanner_root(Path::new("current/prism-core.exe"), ok).is_none());
    }

    #[test]
    fn incomplete_or_stale_definitions_hold_the_download() {
        let root = temp();
        let db = root.join("db");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&db).unwrap();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(2_000_000_000);
        let daily = db.join("daily.cld");
        let record = |epoch: u64| format!("ClamAV-VDB:date:1:2:3:hash:sig:builder:{epoch:<474}");
        let tool = root.join("clamscan.exe");
        let main = db.join("main.cvd");
        let bytecode = db.join("bytecode.cvd");
        fs::write(&main, "fixture").unwrap();
        fs::write(&bytecode, "fixture").unwrap();
        fs::write(&daily, record(2_000_000_000)).unwrap();
        assert!(ready(&root, now).is_none()); // absent scanner
        fs::write(&tool, "fixture").unwrap();
        assert!(ready(&root, now).is_some());
        assert!(ready(&root, now + MAX_AGE).is_some());
        assert!(ready(&root, now + MAX_AGE + Duration::from_secs(1)).is_none());
        assert!(ready(&root, now - Duration::from_secs(1)).is_none());
        fs::write(&daily, "malformed").unwrap();
        assert!(ready(&root, now).is_none());
        fs::remove_file(&daily).unwrap();
        assert!(ready(&root, now).is_none());
        for file in [bytecode, main, tool] {
            fs::remove_file(file).unwrap();
        }
        fs::remove_dir(db).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn require_a_single_positive_result_and_never_report_limits_as_malware() {
        assert_eq!(verdict(Some(0), b"file: OK\r\n"), Verdict::Clean);
        assert_eq!(
            verdict(Some(1), b"file: Test.Signature FOUND\n"),
            Verdict::Threat
        );
        for (code, text) in [
            (None, "file: OK"),
            (Some(2), "file: OK"),
            (Some(1), "file: OK"),
            (
                Some(1),
                "file: Heuristics.Limits.Exceeded.MaxFileSize FOUND",
            ),
            (Some(1), "file: Heuristics.Encrypted.Zip FOUND"),
            (Some(0), "file: Test.Signature FOUND"),
            (Some(0), "file: Empty file"),
            (Some(0), "WARNING: skipped\nfile: OK"),
            (Some(0), "file: OK\nfile: ERROR"),
            (Some(0), ""),
        ] {
            assert_eq!(verdict(code, text.as_bytes()), Verdict::Unscanned);
        }
    }

    #[cfg(windows)]
    #[test]
    #[ignore = "requires an explicitly verified portable ClamAV installation and local definitions"]
    fn local_clamav_smoke() {
        let root = std::env::var_os("PRISM_TEST_OFFLINE_AV")
            .map(PathBuf::from)
            .expect("Set PRISM_TEST_OFFLINE_AV to the verified offline-av directory");
        let path = temp().with_extension("prism-part");
        use std::io::Write;
        fs::File::create_new(&path)
            .unwrap()
            .write_all(b"Prism local scanner test.\n")
            .unwrap();
        let result = guarded_scan(&path, &root);
        fs::remove_file(path).unwrap();
        assert_eq!(result, Verdict::Clean);
    }
}
