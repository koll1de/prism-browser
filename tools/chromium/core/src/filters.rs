//! Network decisions stay local. The host can refresh only the known lists,
//! never specify a cache path, and never allowlist a threat.
use crate::{paths, ui::emit};
use serde_json::json;
use shield::{Kind, LISTS, List, Shield};
use std::collections::HashSet;
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, OnceLock};

const CHUNK_BYTES: usize = 32 * 1024;

enum Update {
    Ready,
    Save(&'static List, String),
}

pub struct Filters {
    engine: Arc<OnceLock<Shield>>,
    allowed: HashSet<String>,
    pending: Option<(&'static List, String)>,
    worker: SyncSender<Update>,
}

impl Filters {
    pub fn new() -> Self {
        let engine = Arc::new(OnceLock::new());
        let (worker, rx) = mpsc::sync_channel(LISTS.len() + 1);
        let shared = engine.clone();
        std::thread::Builder::new()
            .name("shield-cache".into())
            .spawn(move || refresh(&shared, rx))
            .expect("could not start the filter worker");
        Self {
            engine,
            allowed: HashSet::new(),
            pending: None,
            worker,
        }
    }

    pub fn ready(&mut self) {
        let _ = self.worker.try_send(Update::Ready);
    }

    pub fn allow(&mut self, host: &str, allow: bool) {
        // UI hostOf already supplies a URL.hostname without leading www.
        let key = host.to_ascii_lowercase();
        let key = key.trim_start_matches("www.");
        if key.is_empty() || key.len() > 253 || key.contains(['/', '?', '#', '@']) {
            return;
        }
        if allow {
            self.allowed.insert(key.into());
        } else {
            self.allowed.remove(key);
        }
    }

    fn decision(&self, url: &str, source: &str, kind: &str) -> Option<Kind> {
        // The first request waits for the initial cached rules, even if it
        // raced the worker. Later reloads keep the previous rules active.
        let shield = self
            .engine
            .get_or_init(|| Shield::load_cached(&paths::lists_dir()));
        let page = kind == "document";
        let block = shield.check(url, if page { "" } else { source }, kind)?;
        if block != Kind::Threat
            && !self.allowed.is_empty()
            && host_key(if page { url } else { source }).is_some_and(|h| self.allowed.contains(&h))
        {
            return None;
        }
        Some(block)
    }

    pub fn check(&self, id: u64, url: &str, source: &str, kind: &str, sibling: bool) {
        let block = self.decision(url, source, kind).map(Kind::index);
        let same_site = sibling && block.is_none() && same_site(url, source);
        emit(json!({"evt":"decision","id":id,"block":block,"sameSite":same_site}));
    }

    pub fn list_begin(&mut self, file: &str) {
        self.pending = LISTS
            .iter()
            .find(|list| list.file == file)
            .map(|list| (list, String::new()));
    }

    pub fn list_chunk(&mut self, file: &str, text: &str) {
        let Some((list, body)) = &mut self.pending else {
            return;
        };
        // Any invalid chunk poisons the entire transfer. A later list_end
        // cannot commit a valid-looking but incomplete prefix.
        if list.file != file
            || text.len() > CHUNK_BYTES
            || text.len() > shield::MAX_LIST_BYTES - body.len()
        {
            self.cancel();
            return;
        }
        body.push_str(text);
    }

    pub fn list_end(&mut self, file: &str) {
        if let Some((list, body)) = self.pending.take() {
            if list.file == file && !body.is_empty() {
                let _ = self.worker.try_send(Update::Save(list, body));
            }
        }
    }

    pub fn cancel(&mut self) {
        self.pending = None;
    }
}

// Chromium supplies canonical ASCII hosts. Check the full public suffix
// (including private hosting providers) before treating two hosts as one site.
fn same_site(url: &str, source: &str) -> bool {
    fn domain(url: &str) -> Option<&[u8]> {
        let name = url.strip_prefix("https://")?.split('/').next()?;
        if name.split('.').any(|label| {
            label.is_empty()
                || !label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }) {
            return None;
        }
        let d = psl::domain(name.as_bytes())?;
        d.suffix().is_known().then_some(d.as_bytes())
    }
    matches!((domain(url), domain(source)), (Some(a), Some(b)) if a == b)
}

// Chromium supplies serialized URLs. Match the top-level site's hostname,
// including both IPv6 brackets, rather than a prefix of a subresource URL.
fn host_key(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if !matches!(scheme, "http" | "https") {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?;
    if let Some(address) = authority.strip_prefix('[') {
        let (ip, suffix) = address.split_once(']')?;
        if !suffix.is_empty() && !suffix.starts_with(':') {
            return None;
        }
        return ip
            .parse::<std::net::Ipv6Addr>()
            .ok()
            .map(|ip| format!("[{ip}]"));
    }
    let host = authority.split(':').next()?.to_ascii_lowercase();
    Some(host.trim_start_matches("www.").to_owned())
}

// Save from one bounded queue. Group updates that arrive during a reload
// so large engines never compile concurrently or publish out of order.
fn refresh(shared: &OnceLock<Shield>, rx: Receiver<Update>) {
    let dir = paths::lists_dir();
    let engine = shared.get_or_init(|| Shield::load_cached(&dir));
    while let Ok(first) = rx.recv() {
        let mut announce = false;
        let mut changed = false;
        for update in std::iter::once(first).chain(rx.try_iter()) {
            match update {
                Update::Ready => announce = true,
                Update::Save(list, body) => {
                    changed |= shield::save_list(&dir, list, body.as_bytes())
                }
            }
        }
        if changed {
            engine.reload(&dir);
        }
        let status = engine.status();
        emit(
            json!({"evt":"filters", "loaded":status.loaded, "fresh":status.fresh,
                    "total":LISTS.len(), "rules":status.rules}),
        );
        if announce {
            let lists: Vec<_> = shield::stale_lists(&dir, shield::MAX_AGE)
                .iter()
                .map(|list| json!({"file":list.file,"url":list.url}))
                .collect();
            emit(json!({"evt":"lists","lists":lists}));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (Filters, Receiver<Update>) {
        let (worker, rx) = mpsc::sync_channel(2);
        let engine = Shield::from_rules(&[
            (Kind::Tracker, "||metrics.example^\n"),
            (Kind::Threat, "||unsafe.example^\n"),
        ]);
        (
            Filters {
                engine: Arc::new(OnceLock::from(engine)),
                allowed: HashSet::new(),
                pending: None,
                worker,
            },
            rx,
        )
    }

    #[test]
    fn sibling_services_require_the_same_registrable_domain() {
        let page = "https://app.example.co.uk/feed";
        assert!(same_site("https://api.example.co.uk/v1", page));
        assert!(same_site("https://example.co.uk/", page));
        for other in [
            "https://api.another.co.uk/",
            "https://example.co.uk.invalid/",
            "https://api.example.co.uk:8443/",
            "http://api.example.co.uk/",
            "https://user@api.example.co.uk/",
        ] {
            assert!(!same_site(other, page));
        }
        assert!(!same_site("https://a.github.io/", "https://b.github.io/"));
        assert!(!same_site("https://a.site.local/", "https://b.site.local/"));
        assert!(!same_site("https://127.0.0.1/", "https://127.0.0.2/"));
    }

    #[test]
    fn site_exceptions_never_disable_threat_filtering() {
        let (mut filters, _) = fixture();
        let source = "https://www.news.example:443/story";
        let tracker = "https://metrics.example/p.gif";
        let unsafe_url = "https://unsafe.example/path";
        filters.allow("news.example", true);
        assert_eq!(filters.decision(tracker, source, "image"), None);
        assert_eq!(
            filters.decision(tracker, "https://news.example.invalid/", "image"),
            Some(Kind::Tracker)
        );
        assert_eq!(
            filters.decision(unsafe_url, source, "image"),
            Some(Kind::Threat)
        );
        filters.allow("unsafe.example", true);
        assert_eq!(
            filters.decision(unsafe_url, "", "document"),
            Some(Kind::Threat)
        );
        filters.allow("news.example", false);
        assert_eq!(
            filters.decision(tracker, source, "image"),
            Some(Kind::Tracker)
        );
        assert_eq!(
            host_key("https://[::1]:8000/page").as_deref(),
            Some("[::1]")
        );
    }

    #[test]
    fn only_a_complete_known_list_can_reach_the_cache_worker() {
        let (mut filters, rx) = fixture();
        let file = LISTS[0].file;
        filters.list_begin("../prefs.json");
        filters.list_chunk("../prefs.json", "bad");
        filters.list_end("../prefs.json");
        for bad in ["oversize", "interleaved", "canceled"] {
            filters.list_begin(file);
            filters.list_chunk(file, "prefix");
            match bad {
                "oversize" => filters.list_chunk(file, &"a".repeat(CHUNK_BYTES + 1)),
                "interleaved" => filters.list_chunk(LISTS[1].file, "wrong list"),
                _ => filters.cancel(),
            }
            filters.list_chunk(file, "suffix");
            filters.list_end(file);
        }
        assert!(rx.try_recv().is_err());
        filters.list_begin(file);
        filters.list_chunk(file, "first");
        filters.list_chunk(file, "次");
        filters.list_end(file);
        let Update::Save(list, body) = rx.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(list.file, file);
        assert_eq!(body, "first次");
    }
}
