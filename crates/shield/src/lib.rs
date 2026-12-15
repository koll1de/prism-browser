//! Prism's request blocker.
//!
//! Every request a page makes is checked here, on your own computer, against
//! public filter lists. Nothing about your browsing is sent anywhere.
//!
//! Three groups of lists are kept apart so the UI can say what was stopped:
//! dangerous sites (malware and phishing), trackers, and ads.

use adblock::lists::{FilterSet, ParseOptions, RuleTypes, parse_filter};
use adblock::request::Request;
use adblock::Engine;
use std::collections::HashSet;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::{Duration, SystemTime};

/// What a blocked request was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Ad,
    Tracker,
    Threat,
}

impl Kind {
    /// Index used by the UI's three bars: ads, trackers, threats.
    pub fn index(self) -> usize {
        match self {
            Kind::Ad => 0,
            Kind::Tracker => 1,
            Kind::Threat => 2,
        }
    }
}

/// A public filter list Prism downloads and caches.
pub struct List {
    pub file: &'static str,
    pub url: &'static str,
    pub kind: Kind,
}

/// The lists Prism uses. These are the only addresses the blocker ever contacts,
/// and only to download the lists themselves.
pub const LISTS: &[List] = &[
    List { file: "easylist.txt", url: "https://easylist.to/easylist/easylist.txt", kind: Kind::Ad },
    List { file: "ubo-filters.txt", url: "https://ublockorigin.github.io/uAssets/filters/filters.txt", kind: Kind::Ad },
    List { file: "easyprivacy.txt", url: "https://easylist.to/easylist/easyprivacy.txt", kind: Kind::Tracker },
    List { file: "ubo-privacy.txt", url: "https://ublockorigin.github.io/uAssets/filters/privacy.txt", kind: Kind::Tracker },
    List { file: "urlhaus.txt", url: "https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-online.txt", kind: Kind::Threat },
    List { file: "phishing.txt", url: "https://malware-filter.gitlab.io/malware-filter/phishing-filter.txt", kind: Kind::Threat },
    List { file: "ubo-badware.txt", url: "https://ublockorigin.github.io/uAssets/filters/badware.txt", kind: Kind::Threat },
];

/// Lists older than this are downloaded again at startup.
pub const MAX_AGE: Duration = Duration::from_secs(4 * 24 * 60 * 60);
pub const MAX_LIST_BYTES: usize = 32 * 1024 * 1024;
const MIN_DISTINCT_RULES: usize = 12;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FilterStatus {
    pub loaded: usize,
    pub fresh: usize,
    pub rules: usize,
}

// Prism checks network requests only. Keep the validation, counts and engine
// on the same parser settings and avoid retaining unused cosmetic rules.
fn network_options() -> ParseOptions {
    ParseOptions { rule_types: RuleTypes::NetworkOnly, ..ParseOptions::default() }
}

struct Engines {
    threat: Engine,
    tracker: Engine,
    ad: Engine,
    rules: usize,
    // Modification times from the file handles used to build this generation.
    // An unknown time still counts as loaded, but requires a refresh.
    modified: Vec<Option<SystemTime>>,
}

impl Engines {
    fn from_texts(texts: impl IntoIterator<Item = (Kind, String)>) -> Self {
        let mut sets = [FilterSet::new(false), FilterSet::new(false), FilterSet::new(false)];
        let mut rules = 0;
        for (kind, text) in texts {
            rules += text.lines()
                .filter(|line| parse_filter(line, false, network_options()).is_ok())
                .count();
            sets[kind.index()].add_filter_list(text, network_options());
        }
        let [ad, tracker, threat] = sets;
        Engines {
            ad: Engine::new_with_filter_set(ad),
            tracker: Engine::new_with_filter_set(tracker),
            threat: Engine::new_with_filter_set(threat),
            rules,
            modified: Vec::new(),
        }
    }
}

/// The blocker. Cheap to check from any thread.
pub struct Shield {
    engines: RwLock<Engines>,
}

impl Shield {
    /// A blocker with no rules. Blocks nothing until lists are loaded.
    pub fn empty() -> Self {
        Shield { engines: RwLock::new(Engines::from_texts([])) }
    }

    /// A blocker built from rule text, mostly for tests.
    pub fn from_rules(rules: &[(Kind, &str)]) -> Self {
        let texts = rules.iter().map(|(k, t)| (*k, t.to_string()));
        Shield { engines: RwLock::new(Engines::from_texts(texts)) }
    }

    /// Load whatever lists are already cached in `dir`.
    pub fn load_cached(dir: &Path) -> Self {
        let shield = Shield::empty();
        shield.reload(dir);
        shield
    }

    /// Rebuild from usable lists, returning the ones that need a refresh.
    pub fn reload(&self, dir: &Path) -> Vec<&'static List> {
        // Consume each file as it is read instead of cloning all the lists.
        let mut modified = Vec::new();
        let mut stale = Vec::new();
        let texts = LISTS.iter().filter_map(|list| {
            let cached = read_cached(dir, list);
            if !is_fresh(cached.as_ref().and_then(|(_, time)| *time), MAX_AGE) {
                stale.push(list);
            }
            let (text, time) = cached?;
            modified.push(time);
            Some((list.kind, text))
        });
        let mut engines = Engines::from_texts(texts);
        engines.modified = modified;
        if let Ok(mut slot) = self.engines.write() {
            *slot = engines;
        }
        stale
    }

    /// A consistent view of the active engines, independent of newer disk writes.
    pub fn status(&self) -> FilterStatus {
        let Ok(engines) = self.engines.read() else { return FilterStatus::default() };
        FilterStatus {
            loaded: engines.modified.len(),
            fresh: engines.modified.iter().filter(|t| is_fresh(**t, MAX_AGE)).count(),
            rules: engines.rules,
        }
    }

    /// Number of rules currently loaded.
    pub fn rule_count(&self) -> usize {
        self.status().rules
    }

    /// Decide one request. `request_type` uses the adblock names:
    /// "document", "subdocument", "script", "image", "stylesheet", "xhr",
    /// "font", "media", "websocket", "ping", "other".
    ///
    /// Dangerous sites are checked first, then trackers, then ads.
    pub fn check(&self, url: &str, source_url: &str, request_type: &str) -> Option<Kind> {
        let Ok(request) = Request::new(url, source_url, request_type, "GET") else {
            return None;
        };
        let engines = self.engines.read().ok()?;
        if engines.threat.check_network_request(&request).should_block() {
            return Some(Kind::Threat);
        }
        if request_type == "document" {
            // Ad and tracker lists never stop a page you chose to open.
            return None;
        }
        if engines.tracker.check_network_request(&request).should_block() {
            return Some(Kind::Tracker);
        }
        if engines.ad.check_network_request(&request).should_block() {
            return Some(Kind::Ad);
        }
        None
    }
}

/// Where a cached list lives.
pub fn list_path(dir: &Path, list: &List) -> PathBuf {
    dir.join(list.file)
}

fn is_fresh(modified: Option<SystemTime>, max_age: Duration) -> bool {
    modified
        .and_then(|t| SystemTime::now().duration_since(t).ok())
        .is_some_and(|age| age < max_age)
}

// Plain prose is a valid substring filter to adblock. Require a sample of
// distinct, anchored, parseable network blocks used by these public lists.
// Exceptions, comments and cosmetic selectors cannot establish readiness.
fn usable_list(text: &str) -> bool {
    if text.len() > MAX_LIST_BYTES || text.contains('\0') {
        return false;
    }
    let mut sample = HashSet::new();
    for line in text.trim_start_matches('\u{feff}').lines().map(str::trim) {
        if line.starts_with(['<', '{']) {
            return false;
        }
        if sample.len() >= MIN_DISTINCT_RULES {
            continue;
        }
        let Some(rest) = line.strip_prefix("||")
            .or_else(|| line.strip_prefix("|https://"))
            .or_else(|| line.strip_prefix("|http://"))
        else { continue };
        let host = rest.split(['^', '/', '$', '|', ':']).next().unwrap_or_default();
        if host.contains('.') && !host.starts_with('.') && !host.ends_with('.')
            && !line.contains(char::is_whitespace) && !line.contains("badfilter")
            && parse_filter(line, false, network_options()).is_ok()
        {
            sample.insert(line);
        }
    }
    sample.len() >= MIN_DISTINCT_RULES
}

fn read_cached(dir: &Path, list: &List) -> Option<(String, Option<SystemTime>)> {
    let file = fs::File::open(list_path(dir, list)).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_LIST_BYTES as u64 {
        return None;
    }
    let mut text = String::new();
    file.take(MAX_LIST_BYTES as u64 + 1).read_to_string(&mut text).ok()?;
    if text.len() as u64 != meta.len() || !usable_list(&text) {
        return None;
    }
    if text.starts_with('\u{feff}') {
        text.remove(0);
    }
    Some((text, meta.modified().ok()))
}

/// Lists that are missing or older than `max_age` and should be downloaded.
/// The browser downloads them through its own network stack, so the requests
/// use Chromium's network settings.
pub fn stale_lists(dir: &Path, max_age: Duration) -> Vec<&'static List> {
    LISTS.iter().filter(|l| {
        !is_fresh(read_cached(dir, l).and_then(|(_, time)| time), max_age)
    }).collect()
}

/// Save a downloaded list. Rejects bodies that don't look like a filter list
/// (an error page, for example) so a bad download never replaces a good copy.
pub fn save_list(dir: &Path, list: &List, body: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(body) else { return false };
    if !usable_list(text) {
        return false;
    }
    if fs::create_dir_all(dir).is_err() {
        return false;
    }
    let path = list_path(dir, list);
    let tmp = path.with_extension("part");
    if fs::write(&tmp, text).and_then(|_| fs::rename(&tmp, &path)).is_err() {
        let _ = fs::remove_file(tmp);
        return false;
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list_text(prefix: &str) -> String {
        (0..20).map(|i| format!("||{prefix}{i}.example^\n")).collect()
    }

    fn sample() -> Shield {
        Shield::from_rules(&[
            (Kind::Ad, "||ads.example.net^\n/banner/*/ad_\n"),
            (Kind::Tracker, "||tracker.example.org^\n||metrics.example.com^$third-party\n"),
            (Kind::Threat, "||evil.example^\n"),
        ])
    }

    #[test]
    fn blocks_each_kind() {
        let s = sample();
        let page = "https://news.example.de/article";
        assert_eq!(s.check("https://ads.example.net/x.js", page, "script"), Some(Kind::Ad));
        assert_eq!(s.check("https://tracker.example.org/p.gif", page, "image"), Some(Kind::Tracker));
        assert_eq!(s.check("https://evil.example/payload.js", page, "script"), Some(Kind::Threat));
        assert_eq!(s.check("https://cdn.example.de/app.js", page, "script"), None);
    }

    #[test]
    fn opened_pages_only_stopped_when_dangerous() {
        let s = sample();
        assert_eq!(s.check("https://ads.example.net/", "", "document"), None);
        assert_eq!(s.check("https://evil.example/login", "", "document"), Some(Kind::Threat));
    }

    #[test]
    fn threat_rules_preserve_exceptions_and_explicit_scope() {
        let s = Shield::from_rules(&[(Kind::Threat,
            "||evil.example^\n@@||safe.evil.example^\n||assets.example^$script\n")]);
        assert_eq!(s.check("https://safe.evil.example/", "", "document"), None);
        assert_eq!(s.check("https://assets.example/", "", "document"), None);
        assert_eq!(s.check("https://assets.example/a.js", "", "script"), Some(Kind::Threat));
    }

    #[test]
    fn third_party_option_respected() {
        let s = sample();
        let own = "https://metrics.example.com/";
        assert_eq!(s.check("https://metrics.example.com/m.js", own, "script"), None);
        assert_eq!(s.check("https://metrics.example.com/m.js", "https://other.example/", "script"), Some(Kind::Tracker));
    }

    #[test]
    fn save_rejects_junk_and_keeps_good_lists() {
        let dir = std::env::temp_dir().join(format!("shield-save-{}", std::process::id()));
        let list = &LISTS[0];
        assert!(!save_list(&dir, list, b"<html>error</html>"));
        let good = list_text("ads");
        assert!(save_list(&dir, list, good.as_bytes()));
        for bad in [
            format!("<!DOCTYPE html>\n<pre>\n{good}</pre>"),
            format!("{good}<html>upstream error</html>"),
            format!("{good}\0"),
            "Service unavailable\n".repeat(100),
            "||same.example^\n".repeat(40),
            "! ||comment.example^\n##.ad\n".repeat(50),
            good.replace("||", "@@||"),
            good.lines().take(MIN_DISTINCT_RULES - 1).collect::<Vec<_>>().join("\n"),
        ] {
            assert!(!save_list(&dir, list, bad.as_bytes()));
        }
        assert!(!save_list(&dir, list, &[0xff]));
        assert_eq!(fs::read_to_string(list_path(&dir, list)).unwrap(), good);
        assert!(stale_lists(&dir, MAX_AGE).iter().all(|l| l.file != list.file));
        assert_eq!(stale_lists(&dir, MAX_AGE).len(), LISTS.len() - 1);
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn shareable_across_threads() {
        fn check<T: Send + Sync>() {}
        check::<Shield>();
    }

    #[test]
    fn empty_blocks_nothing() {
        let s = Shield::empty();
        assert_eq!(s.status(), FilterStatus::default());
        assert_eq!(s.check("https://ads.example.net/x.js", "https://a.example/", "script"), None);
        assert_eq!(s.rule_count(), 0);
    }

    #[test]
    fn loads_cached_lists() {
        let dir = std::env::temp_dir().join(format!("shield-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("easylist.txt"), format!("! comment\n##.ad\n{}", list_text("ads"))).unwrap();
        fs::write(dir.join("phishing.txt"), list_text("evil")).unwrap();
        let s = Shield::load_cached(&dir);
        assert_eq!(s.status(), FilterStatus { loaded: 2, fresh: 2, rules: 40 });
        assert_eq!(s.check("https://ads0.example/a.js", "https://a.example/", "script"), Some(Kind::Ad));
        assert_eq!(s.check("https://evil0.example/", "", "document"), Some(Kind::Threat));

        // Changes to the disk alone must not alter the status of the active engine.
        fs::write(dir.join("easylist.txt"), "upstream error\n".repeat(100)).unwrap();
        let file = fs::File::options().write(true).open(dir.join("phishing.txt")).unwrap();
        file.set_modified(SystemTime::now() - MAX_AGE - Duration::from_secs(60)).unwrap();
        drop(file);
        assert_eq!(s.status(), FilterStatus { loaded: 2, fresh: 2, rules: 40 });
        assert_eq!(s.reload(&dir).len(), LISTS.len());
        assert_eq!(s.status(), FilterStatus { loaded: 1, fresh: 0, rules: 20 });
        assert_eq!(s.check("https://evil0.example/", "", "document"), Some(Kind::Threat));
        fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn oversized_cache_is_never_loaded_or_counted_as_fresh() {
        let dir = std::env::temp_dir().join(format!("shield-size-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::File::create(dir.join("easylist.txt")).unwrap().set_len(MAX_LIST_BYTES as u64 + 1).unwrap();
        let s = Shield::empty();
        assert_eq!(s.reload(&dir).len(), LISTS.len());
        assert_eq!(s.status(), FilterStatus::default());
        assert_eq!(stale_lists(&dir, MAX_AGE).len(), LISTS.len());
        fs::remove_dir_all(dir).ok();
    }
}
