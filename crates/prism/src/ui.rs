//! The window, the interface page (ui/prism.html) and one native view per tab.
//!
//! The interface is a web page drawn across the whole window. Each tab is a
//! separate Chromium view placed over the interface's page area. The interface
//! tells Rust where that area is and which tab is showing; Rust tells the
//! interface about titles, addresses, loading, blocked requests and downloads.
//!
//! Everything in this file runs on CEF's UI thread.

use crate::{paths, tabs};
use cef::*;
use serde::Deserialize;
use serde_json::json;
use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

/// Browser id of the interface page. Only this page may send commands.
pub static SHELL_ID: AtomicI32 = AtomicI32::new(-1);
/// False while the user has paused web browsing.
pub static NET_ON: AtomicBool = AtomicBool::new(true);

const PREFIX: &str = "\u{1}prism:";
const SHELL_HTML: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/shell.html"));

#[derive(Default, Clone)]
pub struct TabInfo {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub back: bool,
    pub fwd: bool,
}

struct Tab {
    view: BrowserView,
    overlay: Option<OverlayController>,
    info: TabInfo,
}

impl Tab {
    fn detach(self) {
        // Follow CEF's ViewsOverlayBrowser::Destroy. The final BrowserView
        // release closes its browser. A separate CloseBrowser request could
        // dispatch a late close to a widget that has already been destroyed.
        if let Some(overlay) = self.overlay {
            if overlay.is_valid() != 0 {
                overlay.destroy();
            }
        }
        drop(self.view);
    }
}

#[derive(Default)]
struct Ui {
    window: Option<Window>,
    shell: Option<Browser>,
    shell_url: String,
    tabs: HashMap<u32, Tab>,
    rect: Rect,
    cur: u32,
    show: bool,
    modal: bool,
    closing: bool,
    live_browsers: usize,
}

thread_local! {
    static UI: RefCell<Ui> = RefCell::new(Ui::default());
    static TAB_CONTEXT: RefCell<Option<RequestContext>> = const { RefCell::new(None) };
}

/// One request context for all tabs. It shares the normal profile (same
/// cache path) and adds a handler for requests that have no tab, such as
/// service workers, so the blocker and kill switch see those too.
fn tab_context() -> Option<RequestContext> {
    TAB_CONTEXT.with(|slot| {
        if slot.borrow().is_none() {
            let profile = paths::profile_dir().join("Default");
            let settings = RequestContextSettings {
                cache_path: CefString::from(paths::as_str(&profile).as_str()),
                persist_session_cookies: 1,
                ..Default::default()
            };
            let mut handler = tabs::ContextHandler::new();
            *slot.borrow_mut() = request_context_create_context(Some(&settings), Some(&mut handler));
        }
        slot.borrow().clone()
    })
}

fn on_ui_thread() -> bool {
    currently_on(ThreadId::UI) != 0
}

// ---------------------------------------------------------------- window

pub fn open_window() {
    let file = paths::shell_file();
    if std::fs::write(&file, SHELL_HTML).is_err() {
        eprintln!("Prism could not write its interface to {}", file.display());
        return;
    }
    let url = format!("{}?native=1", paths::file_url(&file));
    UI.with(|ui| ui.borrow_mut().shell_url = url.clone());

    let mut client = ShellClient::new();
    let settings = BrowserSettings { background_color: 0xff00_0000, ..Default::default() };
    let mut view_delegate = PrismViewDelegate::new(None);
    let view = browser_view_create(
        Some(&mut client),
        Some(&CefString::from(url.as_str())),
        Some(&settings),
        None,
        None,
        Some(&mut view_delegate),
    );
    let mut window_delegate = PrismWindow::new(RefCell::new(view));
    window_create_top_level(Some(&mut window_delegate));
}

wrap_window_delegate! {
    struct PrismWindow {
        shell_view: RefCell<Option<BrowserView>>,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 1280, height: 820 }
        }
        fn minimum_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 360, height: 480 }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            if let Some(view) = self.shell_view.borrow().as_ref() {
                let mut view = View::from(view);
                window.add_child_view(Some(&mut view));
            }
            window.set_title(Some(&CefString::from("Prism")));
            window.center_window(Some(&Size { width: 1280, height: 820 }));
            window.show();
            UI.with(|ui| ui.borrow_mut().window = Some(window.clone()));
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            shutdown_tabs();
            *self.shell_view.borrow_mut() = None;
            UI.with(|ui| ui.borrow_mut().window = None);
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_resize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            1
        }

        fn can_close(&self, _window: Option<&mut Window>) -> ::std::os::raw::c_int {
            begin_close()
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

wrap_browser_view_delegate! {
    pub struct PrismViewDelegate {
        tab: Option<u32>,
    }

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn on_browser_destroyed(
            &self,
            _view: Option<&mut BrowserView>,
            _browser: Option<&mut Browser>,
        ) {
            // A site may close its own browser before Prism removes the tab.
            // Explicit closes, suspension and shutdown already took the view.
            let Some(id) = self.tab else { return };
            let tab = UI.with(|ui| ui.borrow_mut().tabs.remove(&id));
            if let Some(tab) = tab {
                tab.detach();
                emit(json!({"evt": "tabClosed", "tab": id}));
            }
        }

        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

/// A pending or canceled window close must leave the tabs intact.
fn begin_close() -> i32 {
    let (closing, shell) = UI.with(|ui| {
        let ui = ui.borrow();
        (ui.closing, ui.shell.clone())
    });
    if closing {
        return 1;
    }
    if let Some(host) = shell.and_then(|b| b.host()) {
        if host.try_close_browser() == 0 {
            return 0;
        }
    }
    shutdown_tabs();
    1
}

fn shutdown_tabs() {
    // Take all children before touching CEF. Dropping a view can immediately
    // invoke OnBrowserDestroyed and OnBeforeClose, or finish asynchronously.
    let tabs = UI.with(|ui| {
        let mut ui = ui.borrow_mut();
        if ui.closing {
            return None;
        }
        ui.closing = true;
        Some(std::mem::take(&mut ui.tabs))
    });
    let Some(tabs) = tabs else { return };
    crate::media::cancel_all();
    for tab in tabs.into_values() {
        tab.detach();
    }
}

/// Called for every browser that closes: the interface (`tab` = None) or a tab.
pub fn browser_closed(tab: Option<u32>) {
    if tab.is_none() {
        shutdown_tabs();
        SHELL_ID.store(-1, Ordering::SeqCst);
        let shell = UI.with(|ui| ui.borrow_mut().shell.take());
        drop(shell);
    }
    let last = UI.with(|ui| {
        let mut ui = ui.borrow_mut();
        ui.live_browsers = ui.live_browsers.saturating_sub(1);
        ui.live_browsers == 0
    });
    if last {
        // Release every CEF object before the message loop ends.
        let leftovers = UI.with(|ui| {
            let mut ui = ui.borrow_mut();
            (std::mem::take(&mut ui.tabs), ui.window.take(), ui.shell.take())
        });
        drop(leftovers);
        TAB_CONTEXT.with(|c| c.borrow_mut().take());
        quit_message_loop();
    }
}

pub fn browser_created() {
    UI.with(|ui| ui.borrow_mut().live_browsers += 1);
}

// ---------------------------------------------------------------- messages to the interface

/// Send one event to the interface page. Safe to call from any thread.
pub fn emit(event: serde_json::Value) {
    let code = format!("window.__prism&&window.__prism.on({event})");
    if on_ui_thread() {
        run_in_shell(&code);
    } else {
        let mut task = EmitTask::new(code);
        post_task(ThreadId::UI, Some(&mut task));
    }
}

fn run_in_shell(code: &str) {
    let shell = UI.with(|ui| ui.borrow().shell.clone());
    if let Some(frame) = shell.and_then(|b| b.main_frame()) {
        frame.execute_java_script(
            Some(&CefString::from(code)),
            Some(&CefString::from("prism://bridge")),
            0,
        );
    }
}

wrap_task! {
    struct EmitTask {
        code: String,
    }

    impl Task {
        fn execute(&self) {
            run_in_shell(&self.code);
        }
    }
}

// ---------------------------------------------------------------- the interface page

wrap_client! {
    pub struct ShellClient;

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(ShellDisplay::new())
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(ShellLifeSpan::new())
        }
        fn drag_handler(&self) -> Option<DragHandler> {
            Some(ShellDrag::new())
        }
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(ShellRequests::new())
        }
    }
}

fn is_shell(browser: &Option<&mut Browser>) -> bool {
    browser
        .as_ref()
        .is_some_and(|b| b.identifier() == SHELL_ID.load(Ordering::SeqCst))
}

wrap_display_handler! {
    struct ShellDisplay;

    impl DisplayHandler {
        fn on_console_message(
            &self,
            browser: Option<&mut Browser>,
            _level: LogSeverity,
            message: Option<&CefString>,
            _source: Option<&CefString>,
            _line: ::std::os::raw::c_int,
        ) -> ::std::os::raw::c_int {
            if !is_shell(&browser) {
                return 0;
            }
            let text = message.map(CefString::to_string).unwrap_or_default();
            match text.strip_prefix(PREFIX) {
                Some(json) => {
                    handle_command(json);
                    1
                }
                None => 0,
            }
        }

        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            UI.with(|ui| {
                if let Some(window) = ui.borrow().window.as_ref() {
                    window.set_title(title);
                }
            });
        }
    }
}

wrap_life_span_handler! {
    struct ShellLifeSpan;

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else { return };
            SHELL_ID.store(browser.identifier(), Ordering::SeqCst);
            UI.with(|ui| ui.borrow_mut().shell = Some(browser.clone()));
            browser_created();
        }

        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: ::std::os::raw::c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: ::std::os::raw::c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            // Links opened by the interface become normal tabs.
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            if is_web_url(&url) {
                emit(json!({"evt": "popup", "url": url}));
            }
            1
        }

        fn do_close(&self, _browser: Option<&mut Browser>) -> ::std::os::raw::c_int {
            0
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            browser_closed(None);
        }
    }
}

wrap_drag_handler! {
    struct ShellDrag;

    impl DragHandler {
        fn on_draggable_regions_changed(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            regions: Option<&[DraggableRegion]>,
        ) {
            UI.with(|ui| {
                if let Some(window) = ui.borrow().window.as_ref() {
                    window.set_draggable_regions(regions);
                }
            });
        }
    }
}

wrap_request_handler! {
    struct ShellRequests;

    impl RequestHandler {
        // The interface page stays on its own file. Anything else that tries to
        // load in it is refused, so a website can never become the interface.
        fn on_before_browse(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _user_gesture: ::std::os::raw::c_int,
            _is_redirect: ::std::os::raw::c_int,
        ) -> ::std::os::raw::c_int {
            let main = frame.is_some_and(|f| f.is_main() == 1);
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            let own = UI.with(|ui| ui.borrow().shell_url.clone());
            if !main {
                return 1;
            }
            if url != own {
                if is_web_url(&url) {
                    emit(json!({"evt": "popup", "url": url}));
                }
                return 1;
            }
            0
        }
    }
}

pub fn is_web_url(url: &str) -> bool {
    url.starts_with("https://") || url.starts_with("http://")
}

// ---------------------------------------------------------------- commands from the interface

#[derive(Deserialize, Default)]
#[serde(default)]
struct Command {
    cmd: String,
    tab: u32,
    url: String,
    cur: u32,
    show: bool,
    modal: bool,
    rect: Option<RectIn>,
    web: Vec<u32>,
    on: bool,
    host: String,
    allow: bool,
    action: String,
    id: u32,
    start: Option<u32>,
    end: Option<u32>,
}

#[derive(Deserialize, Default, Clone, Copy)]
struct RectIn {
    x: i32,
    y: i32,
    w: i32,
    h: i32,
}

fn handle_command(json_text: &str) {
    if UI.with(|ui| ui.borrow().closing) {
        return;
    }
    let Ok(c) = serde_json::from_str::<Command>(json_text) else {
        return;
    };
    match c.cmd.as_str() {
        "ready" => {
            emit(json!({
                "evt": "net", "tunnel": false,
                "doh": crate::privacy::DOH_ON.load(Ordering::SeqCst),
                "benchmark": paths::benchmark_url()
            }));
            emit(tabs::filter_status());
        }
        "sync" => sync(&c),
        "load" => load(c.tab, &c.url),
        "probe_idle" => with_browser(c.tab, |b| tabs::probe_idle(c.tab, b, c.id)),
        "probe_media" => with_browser(c.tab, |b| crate::media::request(c.tab, b, c.id)),
        "select_post" => with_browser(c.tab, |b| crate::media::select_post(c.tab, b, c.id, &c.url)),
        "play_tiktok" => crate::media::preview(c.tab, c.id),
        "stop_tiktok" => crate::media::close_preview(c.tab, c.id),
        "save_video" => crate::media::save(c.tab, c.id, c.start, c.end, c.action == "original"),
        "cancel_video" => crate::media::cancel(c.id),
        "stop" => with_browser(c.tab, |b| b.stop_load()),
        "back" => with_browser(c.tab, |b| b.go_back()),
        "forward" => with_browser(c.tab, |b| b.go_forward()),
        "vpn" => {
            NET_ON.store(c.on, Ordering::SeqCst);
            if !c.on {
                crate::media::cancel_all();
                // Manual pause closes pages. Tabs reload on resume.
                let ids: Vec<u32> = UI.with(|ui| ui.borrow().tabs.keys().copied().collect());
                for id in ids {
                    close_tab(id);
                }
                crate::downloads::cancel_all();
            }
        }
        "allow" => tabs::set_allowed(&c.host, c.allow),
        "window" => window_action(&c.action),
        "open_download" => crate::downloads::reveal(c.id),
        _ => {}
    }
}

fn window_action(action: &str) {
    let Some(window) = UI.with(|ui| ui.borrow().window.clone()) else { return };
    {
        match action {
            "min" => window.minimize(),
            "max" => {
                if window.is_maximized() == 1 {
                    window.restore()
                } else {
                    window.maximize()
                }
            }
            "close" => window.close(),
            _ => {}
        }
    }
}

fn with_browser(tab: u32, f: impl FnOnce(&Browser)) {
    let view = UI.with(|ui| ui.borrow().tabs.get(&tab).map(|t| t.view.clone()));
    if let Some(browser) = view.and_then(|v| v.browser()) {
        f(&browser);
    }
}

pub(crate) fn address_changed(tab: u32, url: &str) -> bool {
    UI.with(|ui| ui.borrow().tabs.get(&tab).is_some_and(|t| t.info.url != url))
}

pub(crate) fn active_tiktok(tab: u32) -> bool {
    active_web_tab(tab) && UI.with(|ui| ui.borrow().tabs.get(&tab)
        .is_some_and(|t| crate::media::site(&t.info.url) == Some("tiktok")))
}

pub(crate) fn active_web_tab(tab: u32) -> bool {
    NET_ON.load(Ordering::SeqCst) && UI.with(|ui| {
        let ui = ui.borrow();
        !ui.closing && ui.show && !ui.modal && ui.cur == tab && ui.tabs.contains_key(&tab)
    })
}

// A hidden overlay can still be the current tab while a menu is open.
// Check the shell selection before the probe and again on its async reply.
pub(crate) fn idle_candidate(tab: u32) -> bool {
    UI.with(|ui| {
        let ui = ui.borrow();
        !ui.closing && ui.cur != tab && ui.tabs.get(&tab).is_some_and(|t| !t.info.loading)
    })
}

fn sync(c: &Command) {
    let previous = UI.with(|ui| ui.borrow().cur);
    if previous != c.cur || !c.show {
        crate::media::invalidate(previous);
    }
    tabs::cancel_idle_probe(c.cur);
    // Close views for tabs that no longer show a web page.
    let gone: Vec<u32> = UI.with(|ui| {
        ui.borrow().tabs.keys().filter(|id| !c.web.contains(id)).copied().collect()
    });
    for id in gone {
        close_tab(id);
    }
    UI.with(|ui| {
        let mut ui = ui.borrow_mut();
        if let Some(r) = c.rect {
            ui.rect = Rect { x: r.x, y: r.y, width: r.w.max(0), height: r.h.max(0) };
        }
        ui.cur = c.cur;
        ui.show = c.show && NET_ON.load(Ordering::SeqCst);
        ui.modal = c.modal;
    });
    let missing = UI.with(|ui| !ui.borrow().tabs.contains_key(&c.cur));
    if c.show && c.web.contains(&c.cur) && missing && NET_ON.load(Ordering::SeqCst) {
        emit(json!({"evt": "missing", "tab": c.cur}));
    }
    place_views();
}

fn place_views() {
    // Applying input and visibility changes can re-enter Prism via CEF focus
    // callbacks. Prepare only a snapshot while the UI state is borrowed.
    let (rect, plan) = UI.with(|ui| {
        let ui = ui.borrow();
        let plan: Vec<_> = ui
            .tabs
            .iter()
            .map(|(id, t)| {
                let active = *id == ui.cur;
                (t.view.clone(), t.overlay.clone(), active && ui.show, active && ui.modal)
            })
            .collect();
        (ui.rect.clone(), plan)
    });
    for (view, overlay, visible, blocked) in plan {
        let enabled = i32::from(!blocked);
        if view.is_enabled() != enabled {
            view.set_enabled(enabled);
        }
        let Some(overlay) = overlay else { continue };
        if visible {
            overlay.set_bounds(Some(&rect));
        }
        overlay.set_visible(visible as _);
    }
}

fn load(tab: u32, url: &str) {
    if !is_web_url(url) || !NET_ON.load(Ordering::SeqCst) {
        return;
    }
    let view = UI.with(|ui| ui.borrow().tabs.get(&tab).map(|t| t.view.clone()));
    if let Some(view) = view {
        if let Some(frame) = view.browser().and_then(|b| b.main_frame()) {
            frame.load_url(Some(&CefString::from(url)));
        }
    } else {
        create_tab(tab, url);
    }
}

fn create_tab(tab: u32, url: &str) {
    let window = UI.with(|ui| ui.borrow().window.clone());
    let Some(window) = window else { return };

    let mut client = tabs::TabClient::new(tab);
    let settings = BrowserSettings { background_color: 0xffff_ffff, ..Default::default() };
    let mut delegate = PrismViewDelegate::new(Some(tab));
    let mut context = tab_context();
    let Some(view) = browser_view_create(
        Some(&mut client),
        Some(&CefString::from(url)),
        Some(&settings),
        None,
        context.as_mut(),
        Some(&mut delegate),
    ) else {
        return;
    };
    let mut as_view = View::from(&view);
    let overlay = window.add_overlay_view(Some(&mut as_view), DockingMode::CUSTOM, 1);
    UI.with(|ui| {
        ui.borrow_mut().tabs.insert(
            tab,
            Tab { view, overlay, info: TabInfo { url: url.to_string(), loading: true, ..Default::default() } },
        );
    });
    place_views();
}

fn close_tab(tab: u32) {
    crate::media::invalidate(tab);
    let removed = UI.with(|ui| ui.borrow_mut().tabs.remove(&tab));
    if let Some(tab) = removed {
        tab.detach();
    }
}

// ---------------------------------------------------------------- updates from tabs

/// Change what Rust knows about a tab and tell the interface.
pub fn update_tab(tab: u32, change: impl FnOnce(&mut TabInfo)) {
    let info = UI.with(|ui| {
        let mut ui = ui.borrow_mut();
        let t = ui.tabs.get_mut(&tab)?;
        change(&mut t.info);
        Some(t.info.clone())
    });
    if let Some(i) = info {
        emit(json!({
            "evt": "state", "tab": tab, "url": i.url, "title": i.title,
            "loading": i.loading, "back": i.back, "fwd": i.fwd
        }));
    }
}

/// Open the warning page in a tab whose page was blocked as dangerous.
pub fn show_threat_page(tab: u32, url: String) {
    if !on_ui_thread() {
        let mut task = ThreatTask::new(tab, url);
        post_task(ThreadId::UI, Some(&mut task));
        return;
    }
    let page = crate::tabs::threat_page(&url);
    with_browser(tab, |b| {
        if let Some(frame) = b.main_frame() {
            frame.load_url(Some(&CefString::from(page.as_str())));
        }
    });
}

wrap_task! {
    struct ThreatTask {
        tab: u32,
        url: String,
    }

    impl Task {
        fn execute(&self) {
            show_threat_page(self.tab, self.url.clone());
        }
    }
}
