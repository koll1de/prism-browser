//! Rules for web pages inside tabs: the blocker, popups, shortcuts and
//! reporting titles, addresses and loading state to the interface.

use crate::ui::{self, emit, is_web_url, NET_ON};
use cef::*;
use serde_json::json;
use shield::{Kind, Shield};
use std::collections::HashSet;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex, OnceLock, RwLock};

static SHIELD: OnceLock<Arc<Shield>> = OnceLock::new();
static ALLOWED: LazyLock<RwLock<HashSet<String>>> = LazyLock::new(Default::default);

/// Load the cache, then refresh missing and stale filter lists via Chromium.
pub fn start_shield() {
    let _ = SHIELD.set(Arc::new(Shield::empty()));
    // Validate cached contents off the UI thread. A broken but recently
    // modified file should be fetched again, just like a missing one.
    std::thread::spawn(|| {
        let queue = refresh_shield();
        if !queue.is_empty() {
            let mut task = StartListFetch::new(queue);
            post_task(ThreadId::UI, Some(&mut task));
        }
    });
}

pub fn filter_status() -> serde_json::Value {
    let status = SHIELD.get().map(|s| s.status()).unwrap_or_default();
    json!({
        "evt": "filters", "loaded": status.loaded, "fresh": status.fresh,
        "total": shield::LISTS.len(), "rules": status.rules,
    })
}

// Do not build several large filter engines at once. A queued refresh can
// skip building if a newer request will read all the same on-disk files.
fn refresh_shield() -> Vec<&'static shield::List> {
    use std::sync::atomic::AtomicUsize;
    static REQUESTED: AtomicUsize = AtomicUsize::new(0);
    static REBUILD: Mutex<()> = Mutex::new(());
    let ticket = REQUESTED.fetch_add(1, Ordering::SeqCst).wrapping_add(1);
    let _lock = REBUILD.lock().unwrap_or_else(|e| e.into_inner());
    if ticket == REQUESTED.load(Ordering::SeqCst) {
        if let Some(shield) = SHIELD.get() {
            let stale = shield.reload(&crate::paths::lists_dir());
            emit(filter_status());
            return stale;
        }
    }
    Vec::new()
}

wrap_task! {
    struct StartListFetch {
        queue: Vec<&'static shield::List>,
    }

    impl Task {
        fn execute(&self) {
            fetch_next_list(self.queue.clone());
        }
    }
}

thread_local! {
    // The list download in flight, kept alive until it completes.
    static FETCH: std::cell::RefCell<Option<Urlrequest>> = const { std::cell::RefCell::new(None) };
}

fn fetch_next_list(mut queue: Vec<&'static shield::List>) {
    FETCH.with(|f| f.borrow_mut().take());
    if !NET_ON.load(Ordering::SeqCst) {
        return;
    }
    let Some(list) = queue.pop() else { return };
    let Some(mut request) = request_create() else { return };
    request.set_url(Some(&CefString::from(list.url)));
    request.set_method(Some(&CefString::from("GET")));
    // Don't send or store cookies for these downloads.
    request.set_flags(
        (sys::cef_urlrequest_flags_t::UR_FLAG_DISABLE_CACHE.0
            | sys::cef_urlrequest_flags_t::UR_FLAG_NO_RETRY_ON_5XX.0) as _,
    );
    let mut client = ListFetch::new(
        list.file,
        Arc::new(Mutex::new(Some(Vec::new()))),
        Arc::new(Mutex::new(queue)),
    );
    let in_flight = urlrequest_create(Some(&mut request), Some(&mut client), None);
    FETCH.with(|f| *f.borrow_mut() = in_flight);
}

// None is sticky: after one bad chunk, neither the existing prefix nor
// subsequent smaller chunks can produce a cache replacement.
fn append_list_chunk(body: &mut Option<Vec<u8>>, chunk: &[u8]) -> bool {
    let Some(bytes) = body else { return false };
    if chunk.len() > shield::MAX_LIST_BYTES - bytes.len() {
        *body = None;
        return false;
    }
    bytes.extend_from_slice(chunk);
    true
}

fn complete_list_response(status: i32, mime: &str, encoding: &str, length: &str, size: usize) -> bool {
    if status != 200 || size == 0 || size > shield::MAX_LIST_BYTES {
        return false;
    }
    let mime = mime.split(';').next().unwrap_or_default().trim();
    if !mime.is_empty() && !mime.eq_ignore_ascii_case("text/plain")
        && !mime.eq_ignore_ascii_case("application/octet-stream")
    {
        return false;
    }
    if length.is_empty() {
        return true;
    }
    let Ok(expected) = length.trim().parse::<usize>() else { return false };
    // Content-Length is the encoded size. CEF delivers decoded bytes and
    // reports failed transfers separately via request_status.
    expected > 0 && expected <= shield::MAX_LIST_BYTES
        && (expected == size || (!encoding.is_empty() && !encoding.eq_ignore_ascii_case("identity")))
}

wrap_urlrequest_client! {
    struct ListFetch {
        file: &'static str,
        body: Arc<Mutex<Option<Vec<u8>>>>,
        rest: Arc<Mutex<Vec<&'static shield::List>>>,
    }

    impl UrlrequestClient {
        fn on_download_data(&self, request: Option<&mut Urlrequest>, data: *const u8, data_length: usize) {
            if data_length == 0 {
                return;
            }
            let accepted = self.body.lock().is_ok_and(|mut body| {
                if data.is_null() || data_length > shield::MAX_LIST_BYTES {
                    *body = None;
                    return false;
                }
                // SAFETY: CEF provides this many readable bytes for this callback.
                let chunk = unsafe { std::slice::from_raw_parts(data, data_length) };
                append_list_chunk(&mut body, chunk)
            });
            if !accepted {
                if let Some(request) = request {
                    request.cancel();
                }
            }
        }

        fn on_request_complete(&self, request: Option<&mut Urlrequest>) {
            let body = self.body.lock().ok().and_then(|mut b| b.take());
            let body = body.filter(|bytes| {
                let Some(r) = request else { return false };
                if sys::cef_urlrequest_status_t::from(r.request_status())
                    != sys::cef_urlrequest_status_t::UR_SUCCESS
                {
                    return false;
                }
                let Some(response) = r.response() else { return false };
                let header = |name: &str| {
                    CefString::from(&response.header_by_name(Some(&CefString::from(name)))).to_string()
                };
                header("Content-Range").is_empty() && complete_list_response(
                    response.status(), &CefString::from(&response.mime_type()).to_string(),
                    &header("Content-Encoding"), &header("Content-Length"), bytes.len(),
                )
            });
            let list = shield::LISTS.iter().find(|l| l.file == self.file);
            if let (Some(body), Some(list)) = (body, list) {
                std::thread::spawn(move || {
                    let dir = crate::paths::lists_dir();
                    if shield::save_list(&dir, list, &body) {
                        drop(body);
                        refresh_shield();
                    }
                });
            }
            let rest = self.rest.lock().map(|r| r.clone()).unwrap_or_default();
            fetch_next_list(rest);
        }
    }
}

pub fn set_allowed(host: &str, allow: bool) {
    let host = host_of(&format!("https://{host}"));
    if host.is_empty() {
        return;
    }
    if let Ok(mut set) = ALLOWED.write() {
        if allow {
            set.insert(host);
        } else {
            set.remove(&host);
        }
    }
}

fn host_of(url: &str) -> String {
    // Match hostOf in the UI. Chromium includes brackets on IPv6 hosts,
    // so splitting every address on ':' would give all of them the key '['.
    let Some((_, rest)) = url.split_once("://") else {
        return String::new();
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or("");
    if let Some(ipv6) = host_port.strip_prefix('[') {
        let Some((host, suffix)) = ipv6.split_once(']') else {
            return String::new();
        };
        if !suffix.is_empty() && !suffix.starts_with(':') {
            return String::new();
        }
        return host
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| format!("[{ip}]"))
            .unwrap_or_default();
    }
    let mut host = host_port.split(':').next().unwrap_or("");
    while host.get(..4).is_some_and(|s| s.eq_ignore_ascii_case("www.")) {
        host = &host[4..];
    }
    host.to_ascii_lowercase()
}

fn request_type(t: ResourceType) -> &'static str {
    use sys::cef_resource_type_t as R;
    match sys::cef_resource_type_t::from(t) {
        R::RT_MAIN_FRAME => "document",
        R::RT_SUB_FRAME => "subdocument",
        R::RT_STYLESHEET => "stylesheet",
        R::RT_SCRIPT => "script",
        R::RT_IMAGE | R::RT_FAVICON => "image",
        R::RT_FONT_RESOURCE => "font",
        R::RT_MEDIA => "media",
        R::RT_XHR => "xhr",
        R::RT_PING | R::RT_CSP_REPORT => "ping",
        _ => "other",
    }
}

pub fn threat_page(url: &str) -> String {
    let safe: String = url
        .chars()
        .map(|c| match c {
            '<' => "&lt;".to_string(),
            '>' => "&gt;".to_string(),
            '&' => "&amp;".to_string(),
            '"' => "&quot;".to_string(),
            c => c.to_string(),
        })
        .collect();
    let html = format!(
        "<!doctype html><meta charset=utf-8><title>Blocked</title>\
         <body style=\"margin:0;height:100vh;display:grid;place-items:center;background:#000;color:#e8e9eb;font:16px system-ui\">\
         <div style=\"max-width:520px;padding:24px\"><h1 style=\"font-size:28px;margin:0 0 12px\">Prism stopped a dangerous site</h1>\
         <p>This address is on a public list of malware or phishing sites, so it was not opened.</p>\
         <p style=\"color:#8a8d93;word-break:break-all\">{safe}</p>\
         <button onclick=\"history.back()\" style=\"font:inherit;padding:10px 18px;border-radius:20px;border:0\">Go back</button></div>"
    );
    let mut encoded = String::from("data:text/html;charset=utf-8,");
    for b in html.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => encoded.push(b as char),
            _ => encoded.push_str(&format!("%{b:02X}")),
        }
    }
    encoded
}

// ---------------------------------------------------------------- tab client

wrap_client! {
    pub struct TabClient {
        tab: u32,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(TabDisplay::new(self.tab))
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(TabLoad::new(self.tab))
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(TabLifeSpan::new(self.tab))
        }
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(TabRequests::new(self.tab))
        }
        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(crate::downloads::new_handler())
        }
        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            Some(TabKeys::new(self.tab))
        }
    }
}

wrap_display_handler! {
    struct TabDisplay {
        tab: u32,
    }

    impl DisplayHandler {
        fn on_media_access_change(
            &self,
            _browser: Option<&mut Browser>,
            has_video_access: ::std::os::raw::c_int,
            has_audio_access: ::std::os::raw::c_int,
        ) {
            media_access(self.tab, has_video_access != 0 || has_audio_access != 0);
        }

        fn on_address_change(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            url: Option<&CefString>,
        ) {
            if frame.is_some_and(|f| f.is_main() == 1) {
                cancel_idle_probe(self.tab);
                let url = url.map(CefString::to_string).unwrap_or_default();
                if ui::address_changed(self.tab, &url) {
                    crate::media::invalidate(self.tab);
                }
                if is_web_url(&url) {
                    ui::update_tab(self.tab, |i| i.url = url);
                }
            }
        }

        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            let title = title.map(CefString::to_string).unwrap_or_default();
            ui::update_tab(self.tab, |i| i.title = title);
        }
    }
}

wrap_load_handler! {
    struct TabLoad {
        tab: u32,
    }

    impl LoadHandler {
        fn on_loading_state_change(
            &self,
            _browser: Option<&mut Browser>,
            is_loading: ::std::os::raw::c_int,
            can_go_back: ::std::os::raw::c_int,
            can_go_forward: ::std::os::raw::c_int,
        ) {
            if is_loading != 0 {
                cancel_idle_probe(self.tab);
            }
            ui::update_tab(self.tab, |i| {
                i.loading = is_loading == 1;
                i.back = can_go_back == 1;
                i.fwd = can_go_forward == 1;
            });
        }

        fn on_load_start(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _transition_type: TransitionType,
        ) {
            if frame.is_some_and(|f| f.is_main() == 1) {
                // A background iframe can start loading at any time during a
                // video. Retire the selection only on main document changes.
                crate::media::invalidate(self.tab);
                emit(json!({"evt": "nav", "tab": self.tab}));
            }
        }
    }
}

wrap_life_span_handler! {
    struct TabLifeSpan {
        tab: u32,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, _browser: Option<&mut Browser>) {
            ui::browser_created();
        }

        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: ::std::os::raw::c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            user_gesture: ::std::os::raw::c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            // Pop-ups open as tabs, and only when you clicked something.
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            if user_gesture == 1 && is_web_url(&url) {
                let background = sys::cef_window_open_disposition_t::from(target_disposition)
                    == sys::cef_window_open_disposition_t::CEF_WOD_NEW_BACKGROUND_TAB;
                emit(json!({"evt": "popup", "url": url, "foreground": !background}));
            }
            1
        }

        fn do_close(&self, _browser: Option<&mut Browser>) -> ::std::os::raw::c_int {
            0
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            media_access(self.tab, false);
            crate::media::invalidate(self.tab);
            ui::browser_closed(Some(self.tab));
        }
    }
}

wrap_request_handler! {
    struct TabRequests {
        tab: u32,
    }

    impl RequestHandler {
        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: ::std::os::raw::c_int,
            _is_download: ::std::os::raw::c_int,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut ::std::os::raw::c_int>,
        ) -> Option<ResourceRequestHandler> {
            Some(TabResources::new(self.tab))
        }
    }
}

wrap_request_context_handler! {
    pub struct ContextHandler {}

    impl RequestContextHandler {
        // Used for requests that don't belong to a tab, e.g. service workers.
        // Tab 0 means "no tab": still blocked, just not counted on a tab.
        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: ::std::os::raw::c_int,
            _is_download: ::std::os::raw::c_int,
            _request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut ::std::os::raw::c_int>,
        ) -> Option<ResourceRequestHandler> {
            Some(TabResources::new(0))
        }
    }
}

wrap_resource_request_handler! {
    struct TabResources {
        tab: u32,
    }

    impl ResourceRequestHandler {
        // Runs on the network thread for every request a page makes.
        fn on_before_resource_load(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _callback: Option<&mut Callback>,
        ) -> ReturnValue {
            if !NET_ON.load(Ordering::SeqCst) {
                return ReturnValue::CANCEL;
            }
            let Some(request) = request else { return ReturnValue::CONTINUE };
            let url = CefString::from(&request.url()).to_string();
            if !is_web_url(&url) {
                return ReturnValue::CONTINUE;
            }
            let kind_str = request_type(request.resource_type());
            let is_page = kind_str == "document";
            let source = if is_page {
                String::new()
            } else {
                frame.map(|f| CefString::from(&f.url()).to_string()).unwrap_or_default()
            };
            let top = browser
                .as_ref()
                .and_then(|b| b.main_frame())
                .map(|f| CefString::from(&f.url()).to_string())
                .unwrap_or_default();
            let page_host = host_of(if is_page { &url } else { &top });
            let allowed = ALLOWED.read().map(|s| s.contains(&page_host)).unwrap_or(false);

            let Some(shield) = SHIELD.get() else { return ReturnValue::CONTINUE };
            let Some(kind) = shield.check(&url, &source, kind_str) else {
                return ReturnValue::CONTINUE;
            };
            // "Block on this site" off still never lets a dangerous page through.
            if allowed && kind != Kind::Threat {
                return ReturnValue::CONTINUE;
            }
            emit(json!({"evt": "blocked", "tab": self.tab, "kind": kind.index(), "page": is_page}));
            if is_page && self.tab != 0 {
                ui::show_threat_page(self.tab, url);
            }
            ReturnValue::CANCEL
        }
    }
}

// -------------------------------------------------------- idle tab checks

const IDLE_TIMEOUT: i64 = 1500;

// One read-only, main-document check at the moment of an attempted unload.
// Report only eligibility to the shell. Never relay page values, logs or URLs.
// Do not use a page's own console log as permission to discard a tab.
// A hint for opt-in tab disposal only. Keep interactive pages alive, even with
// empty inputs. Never capture audio to determine playback, as that mutes the site.
const IDLE_EXPRESSION: &str = r#"(() => {
  try {
    return window === window.top && window.length === 0 &&
      document.readyState === 'complete' && document.visibilityState === 'hidden' &&
      document.hasFocus() === false && document.contentType === 'text/html' &&
      navigator.userActivation.hasBeenActive === false &&
      window.onbeforeunload === null && document.designMode === 'off' &&
      document.pictureInPictureElement === null && document.fullscreenElement === null &&
      navigator.mediaSession.playbackState === 'none' &&
      window.scrollX === 0 && window.scrollY === 0 && getSelection()?.isCollapsed === true &&
      document.querySelector(
        'form,input,textarea,select,[contenteditable],[role="textbox"],[role="application"],' +
        'video,audio,iframe,frame,fencedframe,embed,object,canvas,dialog,' +
        '[onbeforeunload],[onload],[onerror],script:not([type="application/ld+json"]):not([type="application/json"])'
      ) === null;
  } catch { return false; }
})()"#;

struct IdleProbe {
    browser_id: i32,
    attempt: u32,
    message_id: i32,
    start: std::time::Instant,
    _registration: Registration,
}

thread_local! {
    static IDLE_PENDING: std::cell::RefCell<std::collections::HashMap<u32, IdleProbe>> =
        Default::default();
    static CAPTURING: std::cell::RefCell<HashSet<u32>> = Default::default();
}

pub(crate) fn cancel_idle_probe(tab: u32) {
    // Drop CEF registration outside the borrow. A cancelled request never grants eligibility.
    drop(IDLE_PENDING.with(|pending| pending.borrow_mut().remove(&tab)));
}

fn media_access(tab: u32, active: bool) {
    cancel_idle_probe(tab);
    CAPTURING.with(|set| {
        if active {
            set.borrow_mut().insert(tab);
        } else {
            set.borrow_mut().remove(&tab);
        }
    });
}

fn reloadable(tab: u32, b: &Browser) -> bool {
    if !NET_ON.load(Ordering::SeqCst)
        || !ui::idle_candidate(tab)
        || CAPTURING.with(|s| s.borrow().contains(&tab))
        || b.is_valid() != 1
        || b.is_loading() != 0
        || b.frame_count() != 1
        || b.can_go_back() != 0
        || b.can_go_forward() != 0
    {
        return false;
    }
    let Some(host) = b.host() else { return false };
    let Some(entry) = host.visible_navigation_entry() else {
        return false;
    };
    entry.is_valid() == 1
        && entry.has_post_data() == 0
        && entry.http_status_code() == 200
        && b.main_frame()
            .is_some_and(|f| is_web_url(&CefString::from(&f.url()).to_string()))
}

fn report_idle(tab: u32, attempt: u32, safe: bool) {
    emit(json!({"evt":"sleepSafe", "tab":tab, "attempt":attempt, "safe":safe}));
}

pub(crate) fn probe_idle(tab: u32, browser: &Browser, attempt: u32) {
    cancel_idle_probe(tab);
    if !reloadable(tab, browser) || submit_idle_probe(tab, browser, attempt).is_none() {
        report_idle(tab, attempt, false);
    }
}

fn submit_idle_probe(tab: u32, browser: &Browser, attempt: u32) -> Option<()> {
    let host = browser.host()?;
    let mut params = dictionary_value_create()?;
    if params.set_string(
        Some(&CefString::from("expression")),
        Some(&CefString::from(IDLE_EXPRESSION)),
    ) != 1
        || params.set_bool(Some(&CefString::from("returnByValue")), 1) != 1
        || params.set_bool(Some(&CefString::from("silent")), 1) != 1
        || params.set_bool(Some(&CefString::from("allowUnsafeEvalBlockedByCSP")), 0) != 1
    {
        return None;
    }
    let mut observer = IdleObserver::new(tab, attempt);
    let registration = host.add_dev_tools_message_observer(Some(&mut observer))?;
    let mut timer = IdleExpiry::new(tab, attempt);
    if post_delayed_task(ThreadId::UI, Some(&mut timer), IDLE_TIMEOUT) == 0 {
        return None;
    }
    let start = std::time::Instant::now();
    let message_id = host.execute_dev_tools_method(
        0,
        Some(&CefString::from("Runtime.evaluate")),
        Some(&mut params),
    );
    if message_id <= 0 {
        return None;
    }
    let probe = IdleProbe {
        browser_id: browser.identifier(),
        attempt,
        message_id,
        start,
        _registration: registration,
    };
    IDLE_PENDING.with(|pending| pending.borrow_mut().insert(tab, probe));
    Some(())
}

fn idle_result_is_true(bytes: &[u8]) -> bool {
    if bytes.len() > 512 {
        return false;
    }
    let Ok(data) = serde_json::from_slice::<serde_json::Value>(bytes) else {
        return false;
    };
    data.get("exceptionDetails").is_none()
        && data["result"]["type"] == "boolean"
        && data["result"]["value"].as_bool() == Some(true)
}

wrap_dev_tools_message_observer! {
    struct IdleObserver { tab: u32, attempt: u32 }
    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(
            &self, browser: Option<&mut Browser>, message_id: i32,
            success: i32, result: Option<&[u8]>,
        ) {
            let Some(b) = browser else { return };
            let id = b.identifier();
            let matches = IDLE_PENDING.with(|m| m.borrow().get(&self.tab).is_some_and(|p|
                p.browser_id == id && p.attempt == self.attempt && p.message_id == message_id
                    && p.start.elapsed().as_millis() < IDLE_TIMEOUT as u128
            ));
            if !matches { return; }
            let safe = success == 1 && result.is_some_and(idle_result_is_true) && reloadable(self.tab, b);
            let (tab, attempt) = (self.tab, self.attempt);
            cancel_idle_probe(tab);
            report_idle(tab, attempt, safe);
        }
    }
}

wrap_task! {
    struct IdleExpiry { tab: u32, attempt: u32 }
    impl Task {
        fn execute(&self) {
            let expired = IDLE_PENDING.with(|m| m.borrow().get(&self.tab)
                .is_some_and(|p| p.attempt == self.attempt));
            if expired {
                cancel_idle_probe(self.tab);
                report_idle(self.tab, self.attempt, false);
            }
        }
    }
}

#[cfg(test)]
#[test]
fn idle_accepts_only_positive_boolean_replies() {
    assert!(idle_result_is_true(
        br#"{"result":{"type":"boolean","value":true}}"#
    ));
    for raw in [
        r#"{"result":{"type":"boolean","value":false}}"#,
        r#"{"result":{"type":"boolean","value":"true"}}"#,
        r#"{"result":{"type":"string","value":true}}"#,
        r#"{"result":{"type":"boolean","value":true},"exceptionDetails":{}}"#,
        r#"{}"#,
        "true",
        "",
    ] {
        assert!(!idle_result_is_true(raw.as_bytes()));
    }
    assert!(!idle_result_is_true(&[0; 513]));
}

#[cfg(target_os = "windows")]
type OsEvent = sys::MSG;
#[cfg(target_os = "linux")]
type OsEvent = sys::XEvent;
#[cfg(target_os = "macos")]
type OsEvent = ::std::os::raw::c_void;

wrap_keyboard_handler! {
    struct TabKeys {
        tab: u32,
    }

    impl KeyboardHandler {
        fn on_pre_key_event(
            &self,
            browser: Option<&mut Browser>,
            event: Option<&KeyEvent>,
            _os_event: Option<&mut OsEvent>,
            _is_keyboard_shortcut: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            let Some(event) = event else { return 0 };
            if sys::cef_key_event_type_t::from(event.type_) != sys::cef_key_event_type_t::KEYEVENT_RAWKEYDOWN {
                return 0;
            }
            let ctrl = event.modifiers & (sys::cef_event_flags_t::EVENTFLAG_CONTROL_DOWN.0 as u32) != 0;
            let alt = event.modifiers & (sys::cef_event_flags_t::EVENTFLAG_ALT_DOWN.0 as u32) != 0;
            let shortcut = match (ctrl, alt, event.windows_key_code) {
                (true, false, 0x54) => Some("new_tab"),       // Ctrl+T
                (true, false, 0x57) => Some("close_tab"),     // Ctrl+W
                (true, false, 0x4C) => Some("focus_address"), // Ctrl+L
                (false, true, 0x50) if ui::active_tiktok(self.tab) => Some("play_tiktok"), // Alt+P
                _ => None,
            };
            if let Some(action) = shortcut {
                emit(json!({"evt": "shortcut", "action": action}));
                return 1;
            }
            let Some(browser) = browser else { return 0 };
            match (ctrl, alt, event.windows_key_code) {
                (false, false, 0x74) | (true, false, 0x52) => browser.reload(), // F5, Ctrl+R
                (false, true, 0x25) => browser.go_back(),                        // Alt+Left
                (false, true, 0x27) => browser.go_forward(),                     // Alt+Right
                _ => return 0,
            }
            let _ = self.tab;
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn first_run_has_no_filter_coverage() {
        assert_eq!(filter_status(), json!({
            "evt":"filters", "loaded":0, "fresh":0, "total":shield::LISTS.len(), "rules":0
        }));
    }

    #[test]
    fn list_response_requires_success_and_complete_plain_text() {
        for status in [0, 204, 206, 301, 304, 403, 404, 500] {
            assert!(!complete_list_response(status, "text/plain", "", "100", 100));
        }
        for mime in ["Text/HTML; charset=utf-8", "application/json", "application/xhtml+xml"] {
            assert!(!complete_list_response(200, mime, "", "100", 100));
        }
        for length in ["50", "200", "bad length", "0"] {
            assert!(!complete_list_response(200, "text/plain", "identity", length, 100));
        }
        assert!(!complete_list_response(200, "text/plain", "", "", 0));
        assert!(!complete_list_response(200, "text/plain", "", "", shield::MAX_LIST_BYTES + 1));
        assert!(complete_list_response(200, "text/plain", "", "100", 100));
        assert!(complete_list_response(200, "text/plain; charset=UTF-8", "", "", 100));
        assert!(complete_list_response(200, "text/plain", "gzip", "50", 100));
    }

    #[test]
    fn overflow_poisons_the_entire_list_download() {
        let mut body = Some(vec![0; shield::MAX_LIST_BYTES - 1]);
        assert!(!append_list_chunk(&mut body, b"ab"));
        assert!(!append_list_chunk(&mut body, b"c"));
        assert!(body.is_none());
    }

    #[test]
    fn hosts() {
        assert_eq!(host_of("https://www.GitHub.com/x?y"), "github.com");
        assert_eq!(host_of("http://user@site.example:8080/a"), "site.example");
        assert_eq!(host_of("https://WWW.Example.test:8443/?x"), "example.test");
        assert_eq!(host_of("https://www.xn--bcher-kva.test/?q=https://example.com/"), "xn--bcher-kva.test");
        assert_eq!(host_of("http://[::1]:8080/x?y"), "[::1]");
        assert_eq!(host_of("https://[2001:DB8::a]/"), "[2001:db8::a]");
        assert_eq!(host_of("http://[::ffff:c000:201]/"), host_of("http://[::ffff:192.0.2.1]/"));
        assert_ne!(host_of("https://[::1]/"), host_of("https://[::2]/"));
        assert_eq!(host_of("https://[::1"), "");
        assert_eq!(host_of("https://[::1]other"), "");
        assert_eq!(host_of("nonsense"), "");
    }

    #[test]
    fn threat_page_escapes_url() {
        let page = threat_page("https://evil.example/<script>");
        assert!(page.starts_with("data:text/html"));
        assert!(!page.contains("<script>"));
    }
}
