//! Download into a fresh staging directory, then scan before publishing.
//! Only a verified file gets its requested name and a Reveal action.

use crate::scan::{self, Verdict};
use crate::ui::emit;
#[cfg(not(prism_core))]
use cef::*;
use serde_json::json;
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, RandomState};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

#[cfg(not(prism_core))]
struct Entry {
    name: String,
    path: PathBuf,
}

#[cfg(not(prism_core))]
static INCOMING: LazyLock<Mutex<HashMap<u32, Entry>>> = LazyLock::new(Default::default);
static VERIFIED: LazyLock<Mutex<HashMap<u32, PathBuf>>> = LazyLock::new(Default::default);

/// Running downloads, so pausing browsing can stop them.
#[cfg(not(prism_core))]
static LIVE: LazyLock<Mutex<HashMap<u32, DownloadItemCallback>>> = LazyLock::new(Default::default);

/// Stop every running browser download.
#[cfg(not(prism_core))]
pub fn cancel_all() {
    let running: Vec<DownloadItemCallback> = LIVE
        .lock()
        .map(|mut l| l.drain().map(|(_, c)| c).collect())
        .unwrap_or_default();
    for callback in running {
        callback.cancel();
    }
}

#[cfg(not(prism_core))]
pub fn new_handler() -> DownloadHandler {
    PrismDownloads::new()
}

fn human_size(bytes: i64) -> String {
    let b = bytes.max(0) as f64;
    match b {
        b if b >= 1e9 => format!("{:.1} GB", b / 1e9),
        b if b >= 1e6 => format!("{:.1} MB", b / 1e6),
        b if b >= 1e3 => format!("{:.0} KB", b / 1e3),
        b => format!("{b:.0} B"),
    }
}

const HELD: &str = "Prism - Held files";

pub(crate) fn safe_name(name: &str) -> String {
    let clean: String = name
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let clean = clean.trim().trim_end_matches(['.', ' ']);
    if clean.is_empty() {
        return "download".into();
    }
    let base = clean
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        base.as_str(),
        "CON" | "NUL" | "PRN" | "AUX" | "CONIN$" | "CONOUT$"
    ) || base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    // Bound the file component, leaving room for suffixes. Never truncate
    // into a different extension.
    let (stem, ext) = split_name(clean);
    let ext = if ext.encode_utf16().count() > 32 {
        ".download"
    } else {
        ext
    };
    let prefix = if device { "_" } else { "" };
    let mut stem = stem.to_owned();
    while stem.len() > 128 {
        stem.pop();
    }
    format!("{prefix}{stem}{ext}")
}

fn split_name(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    }
}

pub(crate) fn stage(dir: &Path) -> io::Result<PathBuf> {
    Ok(stage_dir(dir)?.join("incoming.prism-part"))
}

pub(crate) fn stage_dir(dir: &Path) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let salt = RandomState::new();
    for i in 0..32 {
        let token = salt.hash_one((std::process::id(), i));
        let tmp = dir.join(format!(".prism-{token:016x}"));
        match fs::create_dir(&tmp) {
            Ok(()) => return Ok(tmp),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

fn plain(path: &Path, directory: bool) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            // FILE_ATTRIBUTE_REPARSE_POINT
            return Err(io::ErrorKind::InvalidInput.into());
        }
    }
    if (directory && meta.is_dir()) || (!directory && meta.is_file()) {
        Ok(())
    } else {
        Err(io::ErrorKind::InvalidInput.into())
    }
}

// std::fs::rename can overwrite a destination created during the scan. Use
// a no-replace OS operation for every attempt, including the first one.
#[cfg(windows)]
fn move_new(src: &Path, dest: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn MoveFileW(existing: *const u16, new: *const u16) -> i32;
    }
    let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain([0]).collect() };
    let (src, dest) = (wide(src), wide(dest));
    // SAFETY: Both NUL-terminated UTF-16 buffers outlive this synchronous call.
    if unsafe { MoveFileW(src.as_ptr(), dest.as_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn move_new(src: &Path, dest: &Path) -> io::Result<()> {
    fs::hard_link(src, dest)?;
    // Publication succeeded. Remove only our staging link, never the target.
    let _ = fs::remove_file(src);
    Ok(())
}

fn publish(src: &Path, dir: &Path, name: &str, hold: bool) -> io::Result<PathBuf> {
    let (dir, suffix) = if hold {
        let dir = dir.join(HELD);
        match fs::create_dir(&dir) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => return Err(e),
            _ => {}
        }
        plain(&dir, true)?;
        (dir, ".prism-hold")
    } else {
        (dir.to_owned(), "")
    };
    let (stem, ext) = split_name(name);
    for i in 0..10_000 {
        let counter = if i == 0 {
            String::new()
        } else {
            format!(" ({i})")
        };
        let path = dir.join(format!("{stem}{counter}{ext}{suffix}"));
        match move_new(src, &path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

#[cfg(not(prism_core))]
wrap_download_handler! {
    struct PrismDownloads;

    impl DownloadHandler {
        fn can_download(
            &self,
            _browser: Option<&mut Browser>,
            _url: Option<&CefString>,
            _request_method: Option<&CefString>,
        ) -> ::std::os::raw::c_int {
            crate::ui::NET_ON.load(std::sync::atomic::Ordering::SeqCst) as _
        }

        fn on_before_download(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> ::std::os::raw::c_int {
            let (Some(item), Some(callback)) = (download_item, callback) else { return 0 };
            let id = item.id();
            let name = safe_name(&suggested_name.map(CefString::to_string).unwrap_or_default());
            if !crate::ui::NET_ON.load(std::sync::atomic::Ordering::SeqCst) {
                return 0;
            }
            let Ok(path) = stage(&crate::paths::downloads_dir()) else {
                emit(json!({"evt":"download", "id":id, "name":name, "state":"failed",
                    "reason":"Could not create a temporary folder in Downloads."}));
                return 0;
            };
            VERIFIED.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            INCOMING.lock().unwrap_or_else(|e| e.into_inner()).insert(
                id, Entry { name: name.clone(), path: path.clone() }
            );
            emit(json!({"evt": "download", "id": id, "name": name, "state": "downloading", "percent": 0}));
            callback.cont(Some(&CefString::from(path.to_string_lossy().as_ref())), 0);
            1
        }

        fn on_download_updated(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            callback: Option<&mut DownloadItemCallback>,
        ) {
            let Some(item) = download_item else { return };
            let id = item.id();
            if item.is_in_progress() == 1 {
                if let Some(callback) = callback {
                    if !crate::ui::NET_ON.load(std::sync::atomic::Ordering::SeqCst) {
                        callback.cancel();
                        return;
                    }
                    if let Ok(mut live) = LIVE.lock() {
                        live.insert(id, callback.clone());
                    }
                }
            } else if let Ok(mut live) = LIVE.lock() {
                live.remove(&id);
            }
            let size = human_size(item.total_bytes().max(item.received_bytes()));
            let mut files = INCOMING.lock().unwrap_or_else(|e| e.into_inner());
            let failed = item.is_canceled() == 1 || item.is_interrupted() == 1;
            if failed || item.is_complete() == 1 {
                let Some(Entry { name, path }) = files.remove(&id) else { return };
                drop(files);
                // Only process the path we assigned. CEF handles partial-file
                // cleanup. Never unlink the suggested name or a redirected file.
                if failed || Path::new(&CefString::from(&item.full_path()).to_string()) != path {
                    if let Some(dir) = path.parent() { let _ = fs::remove_dir(dir); }
                    emit(json!({"evt":"download", "id":id, "name":name, "state":"failed"}));
                } else {
                    let fallback = name.clone();
                    let job = std::thread::Builder::new().name("download-scan".into()).spawn(move || {
                        finish_scan(id, name, &path, size, &crate::paths::downloads_dir());
                        if let Some(dir) = path.parent() { let _ = fs::remove_dir(dir); }
                    });
                    if job.is_err() {
                        emit(json!({"evt":"download", "id":id, "name":fallback, "state":"failed",
                            "reason":"Could not start the scan. The download remains in its temporary folder."}));
                    }
                }
                return;
            }
            let Some(entry) = files.get(&id) else { return };
            let percent = item.percent_complete().clamp(0, 98);
            emit(json!({"evt": "download", "id": id, "name": entry.name, "size": size, "state": "downloading", "percent": percent}));
        }
    }
}

/// Called on the media worker. The caller owns its staging directory and
/// should remove it only if empty. A failed move leaves the file in place.
pub fn finish_media(id: u32, name: String, path: PathBuf) {
    finish_reserved(id, name, &path, &crate::paths::downloads_dir());
}

// A native Save As choice must use the same scan, hold, no-overwrite
// and reveal path as an ordinary download.
pub(crate) fn finish_reserved(id: u32, name: String, path: &Path, dir: &Path) {
    let size = fs::symlink_metadata(path)
        .map(|m| human_size(m.len() as i64))
        .unwrap_or_default();
    finish_scan(id, safe_name(&name), path, size, dir);
}

fn process_staged(
    dir: &Path,
    name: &str,
    path: &Path,
    scan: impl FnOnce(&Path) -> Verdict,
) -> io::Result<(Verdict, PathBuf)> {
    let staging = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    if staging.parent() != Some(dir) || staging.file_name().is_none() || staging == dir.join(HELD) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    plain(staging, true)?;
    plain(path, false)?;
    let verdict = scan(path);
    if verdict == Verdict::Missing {
        return Err(io::ErrorKind::NotFound.into());
    }
    plain(staging, true)?;
    plain(path, false)?;
    let dest = publish(path, dir, name, verdict != Verdict::Clean)?;
    Ok((verdict, dest))
}

fn finish_scan(id: u32, mut name: String, path: &Path, size: String, dir: &Path) {
    VERIFIED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(&id);
    emit(json!({"evt":"download","id":id,"name":name,"size":size,"state":"scanning","percent":99}));
    let mut held = false;
    let state = match process_staged(dir, &name, path, scan::scan_file) {
        Ok((verdict, dest)) => {
            if let Some(filename) = dest.file_name() {
                name = filename.to_string_lossy().into_owned();
            }
            held = verdict != Verdict::Clean;
            match verdict {
                Verdict::Clean => {
                    VERIFIED
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .insert(id, dest);
                    "clean"
                }
                Verdict::Threat => "threat",
                Verdict::Unscanned => "unscanned",
                Verdict::Missing => "missing",
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => "missing",
        #[cfg(windows)]
        Err(e) if matches!(e.raw_os_error(), Some(225 | 226)) => "threat",
        Err(_) => {
            emit(
                json!({"evt":"download","id":id,"name":name,"state":"failed",
                "reason":"Could not save the file. Check the destination folder."}),
            );
            return;
        }
    };
    emit(json!({"evt":"download","id":id,"name":name,"size":size,"state":state,"held":held}));
}

/// "Open" shows the file in its folder. Prism never runs downloaded programs itself.
pub fn reveal(id: u32) {
    let path = VERIFIED.lock().ok().and_then(|f| f.get(&id).cloned());
    let Some(path) = path else { return };
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path.display()))
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open")
            .arg("-R")
            .arg(&path)
            .spawn();
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(dir) = path.parent() {
            let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> PathBuf {
        stage(&std::env::temp_dir())
            .unwrap()
            .parent()
            .unwrap()
            .to_owned()
    }

    fn staged(dir: &Path, body: &[u8]) -> PathBuf {
        let path = stage(dir).unwrap();
        fs::write(&path, body).unwrap();
        path
    }

    #[test]
    fn names_are_single_safe_components() {
        assert_eq!(safe_name("a/b:c.txt"), "a_b_c.txt");
        assert_eq!(safe_name(" . .. "), "download");
        assert_eq!(safe_name(""), "download");
        assert_eq!(safe_name("CON.txt"), "_CON.txt");
        assert_eq!(safe_name("lpT1 .txt"), "_lpT1 .txt");
        assert_eq!(safe_name("hello\u{202e}.txt.  "), "hello_.txt");
        assert!(safe_name(&format!("{}.mp4", "🎥".repeat(220))).ends_with(".mp4"));
    }

    #[test]
    fn concurrent_publication_preserves_all_files() {
        let dir = fixture();
        let original = dir.join("report.pdf");
        fs::write(&original, b"personal").unwrap();
        let a = staged(&dir, b"first");
        let b = staged(&dir, b"second");
        assert_ne!(a, b);
        std::thread::scope(|scope| {
            for (file, contents) in [(&a, "first"), (&b, "second")] {
                let dir = &dir;
                scope.spawn(move || {
                    let (_, dest) =
                        process_staged(dir, "report.pdf", file, |_| Verdict::Clean).unwrap();
                    assert_eq!(fs::read_to_string(dest).unwrap(), contents);
                    assert!(!file.exists());
                });
            }
        });
        assert_eq!(fs::read(original).unwrap(), b"personal");
        assert!(dir.join("report (1).pdf").exists());
        assert!(dir.join("report (2).pdf").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn ambiguous_scans_and_detections_are_held_separately() {
        let dir = fixture();
        for expected in [Verdict::Unscanned, Verdict::Threat] {
            let path = staged(&dir, b"inert fixture");
            let (verdict, dest) = process_staged(&dir, "movie.mp4", &path, |_| expected).unwrap();
            assert_eq!(verdict, expected);
            assert_eq!(dest.parent().unwrap(), dir.join(HELD));
            assert_eq!(dest.extension().unwrap(), "prism-hold");
            assert!(!dir.join("movie.mp4").exists());
            assert_eq!(fs::read(dest).unwrap(), b"inert fixture");
        }
        assert_eq!(fs::read_dir(dir.join(HELD)).unwrap().count(), 2);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn move_failure_never_erases_files_or_reveals_them_as_clean() {
        let dir = fixture();
        let reserved = dir.join(HELD);
        fs::write(&reserved, b"personal").unwrap();
        let file = staged(&dir, b"download");
        assert!(process_staged(&dir, "x", &file, |_| Verdict::Unscanned).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"download");
        assert!(process_staged(&dir, "x", &reserved, |_| unreachable!()).is_err());
        assert_eq!(fs::read(&reserved).unwrap(), b"personal");
        let absent = stage(&dir).unwrap();
        let err = process_staged(&dir, "x", &absent, |_| unreachable!()).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert!(!dir.join("x").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sizes() {
        assert_eq!(human_size(184), "184 B");
        assert_eq!(human_size(4_200_000), "4.2 MB");
    }
}
