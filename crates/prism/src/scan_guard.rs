//! Shared identity and Windows write-lock checks for the selected scanner.

use std::fs;
use std::io;
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Clean,
    Threat,
    Unscanned,
    Missing,
}

fn file_error(error: io::Error) -> Verdict {
    // Win32 ERROR_VIRUS_INFECTED and ERROR_VIRUS_DELETED are explicit
    // detections. Ordinary NotFound, permissions or locks are not.
    #[cfg(windows)]
    if matches!(error.raw_os_error(), Some(225 | 226)) {
        return Verdict::Threat;
    }
    if error.kind() == io::ErrorKind::NotFound {
        Verdict::Missing
    } else {
        Verdict::Unscanned
    }
}

pub(super) fn scan_with(path: &Path, scan: impl FnOnce(&Path) -> Verdict) -> Verdict {
    let before = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => meta,
        Ok(_) => return Verdict::Unscanned,
        Err(e) => return file_error(e),
    };
    // Keep a read handle open during the scan. On Windows deny writers and
    // replacement for its duration. A locked download remains unverified.
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // FILE_SHARE_READ
    }
    let _guard = match options.open(path) {
        Ok(file) => file,
        Err(e) => return file_error(e),
    };
    let result = scan(path);
    if result != Verdict::Clean {
        return result;
    }
    match fs::symlink_metadata(path) {
        Ok(after)
            if after.is_file()
                && before.len() == after.len()
                && before
                    .modified()
                    .is_ok_and(|t| after.modified().ok() == Some(t)) =>
        {
            Verdict::Clean
        }
        Ok(_) => Verdict::Unscanned,
        Err(e) => file_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::hash::{BuildHasher, RandomState};

    fn test_path() -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "prism-scan-{:016x}.tmp",
            RandomState::new().hash_one(std::process::id())
        ))
    }

    #[test]
    fn missing_file_is_not_a_detection() {
        let absent = test_path();
        assert_eq!(scan_with(&absent, |_| unreachable!()), Verdict::Missing);
        assert_eq!(
            scan_with(&std::env::temp_dir(), |_| unreachable!()),
            Verdict::Unscanned
        );
    }

    #[test]
    fn only_a_successful_scan_of_the_same_file_passes() {
        let file = test_path();
        fs::File::create_new(&file).unwrap();
        assert_eq!(scan_with(&file, |_| Verdict::Unscanned), Verdict::Unscanned);
        assert_eq!(scan_with(&file, |_| Verdict::Clean), Verdict::Clean);
        let verdict = scan_with(&file, |path| {
            #[cfg(windows)]
            assert!(fs::OpenOptions::new().write(true).open(path).is_err());
            #[cfg(not(windows))]
            fs::write(path, b"changed").unwrap();
            Verdict::Clean
        });
        assert_eq!(
            verdict,
            if cfg!(windows) {
                Verdict::Clean
            } else {
                Verdict::Unscanned
            }
        );
        fs::remove_file(file).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn only_explicit_windows_detections_are_threats() {
        for code in [225, 226] {
            assert_eq!(
                file_error(io::Error::from_raw_os_error(code)),
                Verdict::Threat
            );
        }
        assert_eq!(
            file_error(io::Error::from_raw_os_error(5)),
            Verdict::Unscanned
        );
    }
}
