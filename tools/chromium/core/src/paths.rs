//! Isolate trial data from Prism's CEF profile. The only shared location
//! is the user's ordinary Downloads folder, never used for CI fixtures.
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub(crate) use crate::common_paths::file_url;

struct Locations {
    lists: PathBuf,
    downloads: PathBuf,
}
static DIRS: OnceLock<Locations> = OnceLock::new();

pub fn init() -> io::Result<()> {
    let (root, downloads) = if let Some(value) = std::env::var_os("PRISM_BENCHMARK_PROFILE") {
        let path = PathBuf::from(value);
        let temp = std::env::temp_dir().canonicalize()?;
        // The main process already checked that this profile was empty and
        // may have populated its own Chromium directories since then.
        if !path.is_absolute()
            || !is_benchmark_dir(&path)
            || !path.symlink_metadata()?.is_dir()
            || path.canonicalize()?.parent() != Some(temp.as_path())
            || path.canonicalize()?.file_name() != path.file_name()
        {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let root = path.join("PrismCore");
        std::fs::create_dir(&root)?;
        (root, None)
    } else {
        let base = dirs::data_local_dir().ok_or(io::ErrorKind::NotFound)?;
        (base.join("Prism Chromium"), dirs::download_dir())
    };
    let locations = Locations {
        lists: root.join("Lists"),
        downloads: downloads.unwrap_or_else(|| root.join("Downloads")),
    };
    DIRS.set(locations)
        .map_err(|_| io::ErrorKind::AlreadyExists.into())
}

fn is_benchmark_dir(path: &Path) -> bool {
    path.file_name()
        .and_then(|p| p.to_str())
        .and_then(|s| s.strip_prefix("PrismBench-"))
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

pub fn lists_dir() -> PathBuf {
    DIRS.get().expect("initialized").lists.clone()
}

pub fn downloads_dir() -> PathBuf {
    DIRS.get().expect("initialized").downloads.clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn benchmark_directory_names_are_scoped() {
        assert!(is_benchmark_dir(Path::new(
            "PrismBench-0123456789abcdef0123456789abcdef"
        )));
        for bad in [
            "PrismBench-",
            "PrismBench-0123456789abcdef0123456789abcdeg",
            "Prism Chromium",
        ] {
            assert!(!is_benchmark_dir(Path::new(bad)));
        }
    }
}
