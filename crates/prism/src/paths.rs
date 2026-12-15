//! Where Prism keeps things on disk. Everything lives in one folder:
//! Windows: %LOCALAPPDATA%\Prism

use std::path::{Path, PathBuf};

pub fn root() -> PathBuf {
    if let Some(dir) = benchmark_root() {
        return dir.to_owned();
    }
    let base = dirs::data_local_dir().unwrap_or_else(std::env::temp_dir);
    let dir = base.join("Prism");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

// Benchmarks may use only a freshly created directory under the OS temp folder.
// Never fall back to the user's real profile on a bad benchmark invocation.
fn benchmark_root() -> Option<&'static Path> {
    static ROOT: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    ROOT.get_or_init(|| {
        let path = PathBuf::from(std::env::var_os("PRISM_BENCHMARK_PROFILE")?);
        let id = path
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix("PrismBench-"))
            .unwrap_or_default();
        let temp = std::env::temp_dir().canonicalize().ok();
        let valid = id.len() == 32
            && id.bytes().all(|b| b.is_ascii_hexdigit())
            && path.symlink_metadata().is_ok_and(|m| m.is_dir())
            && path
                .canonicalize()
                .ok()
                .as_deref()
                .and_then(Path::file_name)
                == path.file_name()
            && temp.is_some()
            && path.canonicalize().ok().as_deref().and_then(Path::parent) == temp.as_deref()
            && std::fs::read_dir(&path).is_ok_and(|mut e| e.next().is_none());
        if !valid {
            std::process::exit(2);
        }
        Some(path)
    })
    .as_deref()
}

pub fn benchmark_url() -> Option<String> {
    benchmark_root()?;
    let url = std::env::var("PRISM_BENCHMARK_URL").ok()?;
    let port = url
        .strip_prefix("http://127.0.0.1:")?
        .strip_suffix("/prism-benchmark")?;
    if !port.bytes().all(|b| b.is_ascii_digit()) || port.parse::<u16>().ok()? == 0 {
        return None;
    }
    Some(url)
}

/// Chromium's profile: cookies, history database, cache.
pub fn profile_dir() -> PathBuf {
    root().join("User Data")
}

/// Cached filter lists for the blocker.
pub fn lists_dir() -> PathBuf {
    root().join("Lists")
}

/// The interface page, written here at start-up.
pub fn shell_file() -> PathBuf {
    root().join("shell.html")
}

pub fn downloads_dir() -> PathBuf {
    dirs::download_dir().unwrap_or_else(|| root().join("Downloads"))
}

pub fn as_str(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// file:/// URL for a local path, with unsafe characters escaped.
pub fn file_url(path: &Path) -> String {
    let raw = as_str(path).replace('\\', "/");
    let mut out = String::from("file:///");
    for b in raw.trim_start_matches('/').bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b':' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_urls_escape_spaces() {
        let url = file_url(Path::new(
            "C:\\Users\\Vlad Demo\\AppData\\Local\\Prism\\shell.html",
        ));
        assert_eq!(
            url,
            "file:///C:/Users/Vlad%20Demo/AppData/Local/Prism/shell.html"
        );
    }
}
