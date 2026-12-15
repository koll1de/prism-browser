//! Only the trusted Chromium host talks to these pipes. Web pages only
//! contribute the untrusted metadata value, checked by the same CEF parser.
use crate::{media, media_probe};
use serde_json::{Value, json};
use std::cell::Cell;
use std::collections::HashMap;
use std::io::{self, Write};
use std::time::{Duration, Instant};

thread_local! {
    static ACTIVE: Cell<u32> = const { Cell::new(0) };
}

pub fn active_web_tab(tab: u32) -> bool {
    tab != 0 && ACTIVE.get() == tab
}

pub fn emit(event: Value) {
    // Background scans, media jobs, and filter refreshes can all reply at
    // once. Hold the lock for the entire frame, including the newline.
    let mut pipe = io::stdout().lock();
    let _ = writeln!(pipe, "{event}").and_then(|_| pipe.flush());
}

struct Pending {
    tab: u32,
    id: u32,
    started: Instant,
}

#[derive(Default)]
pub struct Tabs {
    // Only video providers require a document URL to validate a selection.
    documents: HashMap<u32, String>,
    pending: Option<Pending>,
}

impl Tabs {
    fn invalidate(&mut self, tab: u32) {
        self.pending.take_if(|p| p.tab == tab);
        media::invalidate(tab);
    }

    pub fn sync(&mut self, cur: u32, visible: bool) {
        let active = if visible { cur } else { 0 };
        let previous = ACTIVE.replace(active);
        if previous != 0 && previous != active {
            self.pending.take_if(|p| p.tab == previous);
            media::deselect(previous);
        }
    }

    pub fn clear(&mut self) {
        self.sync(0, false);
        self.documents.clear();
        self.pending = None;
    }

    pub fn document(&mut self, tab: u32, url: String) {
        // Even a reload to the same URL is a new document. Empty clears
        // the tab when the native view has been destroyed.
        self.invalidate(tab);
        self.documents.remove(&tab);
        if tab != 0 && url.len() <= 16384 && media::site(&url).is_some() {
            self.documents.insert(tab, url);
        }
    }

    pub fn select_post(&mut self, tab: u32, id: u32, link: &str) {
        if id != 0
            && active_web_tab(tab)
            && self.documents.get(&tab).and_then(|s| media::site(s)) == Some("tiktok")
        {
            self.pending = None;
            media::select_public_post(tab, id, link);
        }
    }

    pub fn probe(&mut self, tab: u32, id: u32) {
        if !active_web_tab(tab) || id == 0 {
            return;
        }
        self.invalidate(tab);
        self.pending = Some(Pending {
            tab,
            id,
            started: Instant::now(),
        });
    }

    fn accepts(&mut self, tab: u32, id: u32, url: &str) -> bool {
        let Some(p) = self.pending.take_if(|p| p.tab == tab && p.id == id) else {
            return false;
        };
        active_web_tab(tab)
            && p.started.elapsed() < Duration::from_millis(media_probe::TIMEOUT_MS as u64)
            && self.documents.get(&tab).map(String::as_str) == Some(url)
    }

    pub fn probed(&mut self, tab: u32, id: u32, url: &str, value: Value) {
        if !self
            .pending
            .as_ref()
            .is_some_and(|p| p.tab == tab && p.id == id)
        {
            return;
        }
        let video = if self.accepts(tab, id, url) {
            let envelope = json!({"result":{"type":"object","value":value}});
            media_probe::parse_result(url, envelope.to_string().as_bytes())
        } else {
            None
        };
        media::probed(tab, id, video);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replies_are_bound_to_one_document_and_one_selection() {
        let url = "https://www.tiktok.com/foryou";
        let mut tabs = Tabs::default();
        tabs.sync(17, true);
        tabs.document(17, url.into());
        tabs.probe(17, 1);
        tabs.document(17, url.into());
        assert!(!tabs.accepts(17, 1, url));
        tabs.probe(17, 2);
        tabs.sync(99, true);
        tabs.sync(17, true);
        assert!(!tabs.accepts(17, 2, url));
        tabs.probe(17, 3);
        assert!(!tabs.accepts(17, 3, "https://www.tiktok.com/other"));
        tabs.probe(17, 4);
        assert!(!tabs.accepts(17, 3, url));
        assert!(tabs.accepts(17, 4, url));
        assert!(!tabs.accepts(17, 4, url));
        tabs.clear();
        assert!(!active_web_tab(17));
    }
}
