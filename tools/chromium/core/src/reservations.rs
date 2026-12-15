//! Electron needs to set a save path synchronously. Reserve a small number
//! of fresh directories first. The host can complete by ID only, and only the
//! original Rust scanner may publish or reveal a download.
use crate::{downloads, paths, ui::emit};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::thread::JoinHandle;

struct Reservation {
    path: PathBuf,
    directory: PathBuf,
    name: Option<String>,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        // Never recurse, follow a suggested filename, or remove a file that
        // could not be published. Electron cleans up its own partial file.
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

#[derive(Default)]
pub struct Reservations {
    entries: HashMap<u32, Reservation>,
    scans: Vec<JoinHandle<()>>,
    last_id: u32,
}

impl Reservations {
    fn insert(&mut self, id: u32, dir: &Path) -> Option<PathBuf> {
        // Media jobs own the high half. Reusing an old ID could reveal a
        // different file through a delayed UI action.
        if id <= self.last_id || id >= 0x8000_0000 || self.entries.len() >= 16 {
            return None;
        }
        let path = downloads::stage(dir).ok()?;
        self.entries.insert(
            id,
            Reservation {
                path: path.clone(),
                directory: dir.to_owned(),
                name: None,
            },
        );
        self.last_id = id;
        Some(path)
    }

    pub fn reserve(&mut self, id: u32) {
        let path = self.insert(id, &paths::downloads_dir());
        emit(json!({"evt":"reserved","id":id,"path":path}));
    }

    // The main process supplies an existing directory from a native dialog.
    // The page cannot choose a path, nor can a later message change it.
    fn selected_dir(dir: &Path) -> bool {
        use std::path::Component;
        if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir)) {
            return false;
        }
        #[cfg(windows)]
        if !matches!(dir.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), std::path::Prefix::Disk(_)))
        {
            return false;
        }
        dir.symlink_metadata()
            .is_ok_and(|m| m.is_dir() && !m.is_symlink())
    }

    pub fn reserve_video(&mut self, id: u32, dir: &Path) {
        let path = Self::selected_dir(dir)
            .then(|| self.insert(id, dir))
            .flatten();
        emit(json!({"evt":"reserved","id":id,"path":path}));
    }

    pub fn start(&mut self, id: u32, name: String) {
        if let Some(entry) = self.entries.get_mut(&id).filter(|e| e.name.is_none()) {
            let name = downloads::safe_name(&name);
            emit(json!({"evt":"download","id":id,"name":name,"state":"downloading","percent":0}));
            entry.name = Some(name);
        }
    }

    pub fn done(&mut self, id: u32, ok: bool) {
        let Some(mut slot) = self.entries.remove(&id) else {
            return;
        };
        let Some(name) = slot.name.take() else { return };
        self.scans.retain(|scan| !scan.is_finished());
        if ok && self.scans.len() < 4 {
            let target = name.clone();
            let job = std::thread::Builder::new()
                .name("download-scan".into())
                .spawn(move || {
                    // Keep the reservation alive until the scan and publication finish.
                    downloads::finish_reserved(id, target, &slot.path, &slot.directory);
                    drop(slot);
                });
            if let Ok(job) = job {
                self.scans.push(job);
                return;
            }
        }
        emit(json!({"evt":"download","id":id,"name":name,"state":"failed"}));
    }

    pub fn cancel(&mut self) {
        for id in self.entries.keys().copied().collect::<Vec<_>>() {
            self.done(id, false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn video_reservation_belongs_to_the_selected_existing_directory() {
        let mut slots = Reservations::default();
        let dir = downloads::stage_dir(&std::env::temp_dir()).unwrap();
        assert!(Reservations::selected_dir(&dir));
        assert!(!Reservations::selected_dir(Path::new("relative")));
        assert!(!Reservations::selected_dir(&dir.join("..")));
        assert!(!Reservations::selected_dir(&dir.join("missing")));
        let path = slots.insert(1, &dir).unwrap();
        assert_eq!(path.parent().and_then(Path::parent), Some(dir.as_path()));
        assert_eq!(slots.entries[&1].directory, dir);
        slots.cancel();
        assert!(!path.parent().unwrap().exists());
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn reservations_are_single_use_and_never_accept_external_paths() {
        let mut slots = Reservations::default();
        let dir = downloads::stage_dir(&std::env::temp_dir()).unwrap();
        assert!(slots.insert(0, &dir).is_none());
        assert!(slots.insert(0x8000_0000, &dir).is_none());
        let path = slots.insert(1, &dir).unwrap();
        assert_eq!(path.parent().and_then(Path::parent), Some(dir.as_path()));
        assert!(slots.insert(1, &dir).is_none());
        slots.done(1, true); // no start, never scan
        assert!(!path.parent().unwrap().exists());
        assert!(slots.insert(1, &dir).is_none());
        let other = slots.insert(2, &dir).unwrap();
        assert_ne!(other, path);
        slots.cancel();
        std::fs::remove_dir(dir).unwrap();
    }
}
