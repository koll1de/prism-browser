//! The shell receives an expiring selection, never an arbitrary downloader API.
use crate::{downloads, media_plan, media_worker, paths, ui};
#[cfg(not(prism_core))]
use crate::media_probe;
#[cfg(not(prism_core))]
use cef::Browser;
use crate::media_probe::Video;
use serde_json::json;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

pub(crate) use media_plan::site;

struct Selection {
    tab: u32,
    attempt: u32,
    video: Video,
    time: Instant,
}
thread_local! {
    static SELECTION: RefCell<Option<Selection>> = const { RefCell::new(None) };
}
static JOBS: LazyLock<Mutex<HashMap<u32, Arc<AtomicBool>>>> = LazyLock::new(Default::default);
static NEXT_JOB: AtomicU32 = AtomicU32::new(0x8000_0000);

pub fn invalidate(tab: u32) {
    close_preview(tab, 0);
    clear_selection(tab);
}

fn clear_selection(tab: u32) {
    SELECTION.with(|s| {
        s.borrow_mut().take_if(|v| v.tab == tab);
    });
    #[cfg(not(prism_core))]
    media_probe::cancel(tab);
}

// Only a finished local preview may outlive focus. Never let a tab switch
// preserve download authorization or an in-progress network job.
#[cfg(prism_core)]
pub fn deselect(tab: u32) {
    clear_selection(tab);
    let keep = preview_state()
        .as_ref()
        .is_some_and(|p| p.tab == tab && p.pinned && p.ready.is_some());
    if !keep {
        close_preview(tab, 0);
    }
}

#[cfg(not(prism_core))]
pub fn request(tab: u32, browser: &Browser, attempt: u32) {
    invalidate(tab);
    if attempt != 0 && ui::active_web_tab(tab) {
        media_probe::probe(tab, browser, attempt);
    }
}

// A manual selection is a separate, explicit action in the trusted shell.
// Only a canonical public post is accepted, even when the page player is gone.
#[cfg(not(prism_core))]
pub fn select_post(tab: u32, browser: &Browser, attempt: u32, link: &str) {
    if attempt == 0
        || media_probe::current_document(tab, browser)
            .as_deref()
            .and_then(site)
            != Some("tiktok")
    {
        return;
    }
    select_public_post(tab, attempt, link);
}

pub(crate) fn select_public_post(tab: u32, attempt: u32, link: &str) {
    invalidate(tab);
    let video = media_plan::tiktok_post(link, None, None).map(|p| Video {
        url: p.url,
        duration: 0.0,
        position: 0.0,
        playback_error: true,
    });
    probed(tab, attempt, video);
}

pub fn probed(tab: u32, attempt: u32, video: Option<Video>) {
    if !ui::active_web_tab(tab) {
        return;
    }
    let Some(video) = video else {
        ui::emit(json!({"evt":"media", "tab":tab, "attempt":attempt, "site":null}));
        return;
    };
    let provider = site(&video.url);
    // Copy and download actions share the same validated public TikTok link.
    let msg = json!({"evt":"media", "tab":tab, "attempt":attempt, "site":provider,
        "duration":video.duration, "position":video.position, "playbackError":video.playback_error,
        "link":(provider==Some("tiktok")).then_some(&video.url)});
    SELECTION.with(|s| {
        *s.borrow_mut() = Some(Selection {
            tab,
            attempt,
            video,
            time: Instant::now(),
        })
    });
    ui::emit(msg);
}

fn error(tab: u32, reason: &str) {
    ui::emit(json!({"evt":"mediaError","tab":tab,"reason":reason}));
}

// Only the trusted shell can start or play one temporary preview. No file
// handle, local path, cookie or stream URL is exposed to the web page.
struct PreviewFiles(PathBuf);

impl PreviewFiles {
    fn stage_original(&self, stage: &std::path::Path) -> Result<PathBuf, &'static str> {
        let file = stage.join("video.mp4");
        let original = self.0.join("video.mp4");
        if !original
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() > 0)
        {
            return Err("Video unavailable. Select it again.");
        }
        let mut src =
            std::fs::File::open(original).map_err(|_| "Could not read the original video.")?;
        let mut dst =
            std::fs::File::create_new(&file).map_err(|_| "Could not save the original video.")?;
        std::io::copy(&mut src, &mut dst).map_err(|_| "Could not save the original video.")?;
        Ok(file)
    }
}

impl Drop for PreviewFiles {
    fn drop(&mut self) {
        remove_media_files(&self.0);
    }
}

fn remove_media_files(dir: &std::path::Path) {
    // This is a new per-job folder. Only delete the tools' own files.
    if dir.symlink_metadata().is_ok_and(|m| m.is_dir()) {
        if let Ok(files) = std::fs::read_dir(dir) {
            for file in files.flatten() {
                if file.file_name().to_string_lossy().starts_with("video.")
                    && file.file_type().is_ok_and(|t| t.is_file())
                {
                    let _ = std::fs::remove_file(file.path());
                }
            }
        }
        let _ = std::fs::remove_dir(dir);
    }
}

struct Preview {
    tab: u32,
    attempt: u32,
    url: String,
    cancel: Arc<AtomicBool>,
    ready: Option<Arc<PreviewFiles>>,
    #[cfg(prism_core)]
    pinned: bool,
}

fn preview_state() -> std::sync::MutexGuard<'static, Option<Preview>> {
    static PREVIEW: Mutex<Option<Preview>> = Mutex::new(None);
    PREVIEW.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn close_preview(tab: u32, attempt: u32) {
    let old = preview_state().take_if(|p| p.tab == tab && (attempt == 0 || p.attempt == attempt));
    if let Some(old) = old {
        old.cancel.store(true, Ordering::Release);
    }
}

#[cfg(prism_core)]
pub fn pin_preview(tab: u32, attempt: u32, pin: bool) {
    if attempt == 0 || !ui::active_web_tab(tab) {
        return;
    }
    if let Some(p) = preview_state()
        .as_mut()
        .filter(|p| p.tab == tab && p.attempt == attempt && p.ready.is_some())
    {
        p.pinned = pin;
    }
}

pub fn preview(tab: u32, attempt: u32) {
    if !ui::active_web_tab(tab) {
        return;
    }
    let plan = SELECTION.with(|s| {
        let s = s.borrow();
        let v = s.as_ref().filter(|v| {
            v.tab == tab && v.attempt == attempt && v.time.elapsed() < Duration::from_secs(30)
        })?;
        media_plan::tiktok_post(&v.video.url, None, None)
    });
    let failed = |reason: &str| {
        ui::emit(json!({"evt":"preview", "tab":tab,
        "attempt":attempt,"reason":reason}))
    };
    let Some(plan) = plan else {
        return failed("The video changed. Open the post and try again.");
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let old = preview_state().replace(Preview {
        tab,
        attempt,
        url: plan.url.clone(),
        cancel: cancel.clone(),
        ready: None,
        #[cfg(prism_core)]
        pinned: false,
    });
    if let Some(old) = old {
        old.cancel.store(true, Ordering::Release);
    }
    let job = std::thread::Builder::new()
        .name("tiktok-player".into())
        .spawn(move || {
            let result = (|| {
                let dir = downloads::stage_dir(&std::env::temp_dir())
                    .map_err(|_| "Could not reserve a preview folder.")?;
                let files = Arc::new(PreviewFiles(dir));
                let path = media_worker::preview(&plan, &files.0, &cancel)?;
                Ok::<_, &'static str>((files, paths::file_url(&path)))
            })();
            let mut state = preview_state();
            let Some(active) = state.as_mut().filter(|p| Arc::ptr_eq(&p.cancel, &cancel)) else {
                return; // the user already left this post
            };
            let event = match result {
                Ok((files, url)) => {
                    active.ready = Some(files);
                    json!({"evt":"preview","tab":tab,"attempt":attempt,"url":url})
                }
                Err(reason) => {
                    state.take();
                    json!({"evt":"preview","tab":tab,"attempt":attempt,"reason":reason})
                }
            };
            drop(state);
            if !cancel.load(Ordering::Acquire) {
                ui::emit(event);
            }
        });
    if job.is_err() {
        close_preview(tab, attempt);
        failed("Could not start the TikTok player.");
    }
}

pub fn save(tab: u32, attempt: u32, start: Option<u32>, end: Option<u32>, original: bool) {
    if !ui::active_web_tab(tab) {
        return;
    }
    let chosen = SELECTION.with(|s| {
        s.borrow_mut()
            .take_if(|v| v.tab == tab && v.attempt == attempt)
    });
    let Some(chosen) = chosen else {
        return error(tab, "The video changed. Select it again.");
    };
    // Keep an independent reference while the panel closes. A long preview
    // may outlast the network selection. Only reuse that exact local file.
    let cached = preview_state()
        .as_ref()
        .filter(|p| p.tab == tab && p.attempt == attempt && p.url == chosen.video.url)
        .and_then(|p| p.ready.clone());
    if cached.is_none() && chosen.time.elapsed() >= Duration::from_secs(600) {
        return error(tab, "The video changed. Select it again.");
    }
    let plan = if chosen.video.playback_error {
        media_plan::tiktok_post(&chosen.video.url, start, end)
    } else {
        media_plan::plan(&chosen.video.url, chosen.video.duration, start, end)
    };
    let Some(plan) = plan else {
        return error(tab, "Choose a valid start and end time.");
    };
    let id = NEXT_JOB.fetch_add(1, Ordering::Relaxed);
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = JOBS.lock().unwrap_or_else(|e| e.into_inner());
        if jobs.len() >= 2 {
            drop(jobs);
            return error(
                tab,
                "Two video downloads are running. Wait for one to finish.",
            );
        }
        jobs.insert(id, cancel.clone());
    }
    let compatible = !original && site(&plan.url) == Some("tiktok");
    let name = plan.name.clone();
    ui::emit(json!({"evt":"download","id":id,"name":name,"state":"downloading","media":true}));
    let job = std::thread::Builder::new().name("video-download".into()).spawn(move || {
        let mut owned = None;
        let result = (|| {
            if cancel.load(Ordering::Acquire) { return Err("Canceled"); }
            let dir = downloads::stage_dir(&paths::downloads_dir())
                .map_err(|_| "Could not reserve a video folder")?;
            let stage = owned.insert(dir);
            let source = if let Some(cached) = cached {
                cached.stage_original(stage)?
            } else {
                media_worker::fetch(&plan, stage, &cancel)?
            };
            if !compatible {
                return Ok(source);
            }
            ui::emit(json!({"evt":"download","id":id,"name":plan.name,"state":"converting","media":true}));
            let playable = media_worker::windows_mp4(stage, &cancel)?;
            // Only remove the worker's own temporary copy. Never touch files
            // already in Downloads or the originals in the open player.
            if playable != source {
                let _ = std::fs::remove_file(source);
            }
            Ok(playable)
        })();
        JOBS.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        let result = if cancel.load(Ordering::Acquire) { Err("Canceled") } else { result };
        match result {
            Ok(file) => {
                downloads::finish_media(id, plan.name, file);
                // Leave any held file intact if final publication failed.
                if let Some(dir) = owned { let _ = std::fs::remove_dir(dir); }
            }
            Err(reason) => {
                if let Some(dir) = owned {
                    remove_media_files(&dir);
                }
                ui::emit(json!({"evt":"download","id":id,"name":plan.name,"state":"failed","reason":reason}));
            }
        }
    });
    if job.is_err() {
        JOBS.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        ui::emit(
            json!({"evt":"download","id":id,"name":name,"state":"failed","reason":"Could not start the video download."}),
        );
    }
}

pub fn cancel(id: u32) {
    if let Some(flag) = JOBS.lock().unwrap_or_else(|e| e.into_inner()).get(&id) {
        flag.store(true, Ordering::Release);
    }
}

pub fn cancel_all() {
    if let Some(p) = preview_state().take() {
        p.cancel.store(true, Ordering::Release);
    }
    for flag in JOBS.lock().unwrap_or_else(|e| e.into_inner()).values() {
        flag.store(true, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    static PREVIEW_TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn closing_preview_during_save_keeps_only_the_selected_original() {
        let _lock = PREVIEW_TEST.lock().unwrap();
        let dir = downloads::stage_dir(&std::env::temp_dir()).unwrap();
        let stage = downloads::stage_dir(&std::env::temp_dir()).unwrap();
        fs::write(dir.join("video.mp4"), b"original").unwrap();
        fs::write(dir.join("video.webm"), b"preview").unwrap();
        let files = Arc::new(PreviewFiles(dir.clone()));
        let cancel = Arc::new(AtomicBool::new(false));
        preview_state().replace(Preview {
            tab: 4,
            attempt: 9,
            url: String::new(),
            cancel: cancel.clone(),
            ready: Some(files.clone()),
            #[cfg(prism_core)]
            pinned: false,
        });
        close_preview(4, 8);
        close_preview(3, 0);
        assert!(!cancel.load(Ordering::Acquire));
        close_preview(4, 9);
        assert!(cancel.load(Ordering::Acquire));
        let output = files.stage_original(&stage).unwrap();
        assert!(files.stage_original(&stage).is_err());
        drop(files);
        assert!(!dir.exists());
        assert_eq!(fs::read(output).unwrap(), b"original");
        remove_media_files(&stage);
    }

    #[cfg(prism_core)]
    #[test]
    fn only_a_ready_pinned_preview_survives_switching_and_never_its_save_permission() {
        let _lock = PREVIEW_TEST.lock().unwrap();
        let mut tabs = ui::Tabs::default();
        let post = "https://www.tiktok.com/@demo/video/7545678912345678901";
        for (ready, attempt, unpin, keep) in [
            (false, 9, false, false),
            (true, 8, false, false),
            (true, 9, true, false),
            (true, 9, false, true),
        ] {
            tabs.sync(4, true);
            tabs.document(4, post.into());
            select_public_post(4, 9, post);
            assert!(SELECTION.with(|s| s.borrow().is_some()));
            let cancel = Arc::new(AtomicBool::new(false));
            let dir = downloads::stage_dir(&std::env::temp_dir()).unwrap();
            let files = Arc::new(PreviewFiles(dir.clone()));
            preview_state().replace(Preview {
                tab: 4,
                attempt: 9,
                url: post.into(),
                cancel: cancel.clone(),
                ready: ready.then(|| files.clone()),
                pinned: false,
            });
            drop(files);
            pin_preview(4, attempt, true);
            if unpin {
                pin_preview(4, 9, false);
            }
            tabs.sync(5, true);
            assert!(SELECTION.with(|s| s.borrow().is_none()));
            assert_eq!(dir.exists(), keep);
            assert_eq!(cancel.load(Ordering::Acquire), !keep);
            tabs.document(4, String::new());
            assert!(cancel.load(Ordering::Acquire));
            assert!(!dir.exists());
        }
        tabs.clear();
    }
}
