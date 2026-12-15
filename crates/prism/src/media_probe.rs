//! Single-use metadata request for the active tab. No player controls, source
//! URLs, account access, network requests or persistent script on the page.

use crate::media;
#[cfg(not(prism_core))]
use crate::ui;
#[cfg(not(prism_core))]
use cef::*;
use serde::Deserialize;
#[cfg(not(prism_core))]
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

#[derive(Clone, Debug)]
pub struct Video {
    pub url: String,
    pub duration: f64,
    pub position: f64,
    pub playback_error: bool,
}

pub(crate) const TIMEOUT_MS: i64 = 2000;
#[cfg(not(prism_core))]
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

// Evaluate once in the main document. Return only simple identifiers and
// seconds. Never use global canonical metadata for a scrolling feed.
#[cfg(not(prism_core))]
const MEDIA_EXPRESSION: &str = r#"(() => {
  try {
    if (window !== window.top || document.visibilityState !== 'visible') return null;
    const page = new URL(window.location.href);
    const on = (u, hosts) => u.protocol === 'https:' && !u.username && !u.password &&
      !u.port && hosts.includes(u.hostname);
    const yt = u => on(u, ['www.youtube.com', 'youtube.com', 'm.youtube.com']);
    const tt = u => on(u, ['www.tiktok.com', 'tiktok.com', 'm.tiktok.com']);
    if (!yt(page) && !tt(page)) return null;

    // Use the visible portion, not the box size of a preloaded offscreen clip.
    // Avoid a guess when two players are equally plausible.
    const players = '[data-e2e="browse-video"],[data-e2e="video-player"],[data-e2e="feed-video"],[data-e2e="video-container"]';
    const cards = 'article,[role="article"],[data-e2e="recommend-list-item-container"],' +
                  '[data-e2e="recommend-list-item"],[data-e2e="feed-item"],[id^="feed-item-"]';
    const live = '[data-e2e="live-player"],[data-e2e="live-card"],a[href*="/live"]';
    const center = (node, minWidth = 96, minHeight = 72) => {
      if (!node.isConnected || node.closest('[inert],[hidden],[aria-hidden="true"]') ||
          !node.checkVisibility({ opacityProperty: true, visibilityProperty: true,
                                  contentVisibilityAuto: true })) return null;
      const r = node.getBoundingClientRect();
      const left = Math.max(0, r.left), top = Math.max(0, r.top);
      const w = Math.min(innerWidth, r.right) - left, h = Math.min(innerHeight, r.bottom) - top;
      if (!(w >= minWidth && h >= minHeight && w >= Math.min(innerWidth, r.width) * .55 &&
            h >= Math.min(innerHeight, r.height) * .55)) return null;
      return document.elementFromPoint(left + w / 2, top + h / 2);
    };
    const all = document.querySelectorAll('video');
    const visible = [];
    for (const v of all) {
      const hit = center(v);
      const player = v.closest('#movie_player,.html5-video-player,' + players);
      const wrapper = v.parentElement;
      if (!hit || !(hit === v || player?.contains(hit) ||
          (wrapper !== document.body && wrapper?.contains(hit) &&
           wrapper.querySelectorAll('video').length === 1))) continue;
      visible.push(v);
    }
    const playing = visible.filter(v => !v.paused);
    const v = playing.length === 1 ? playing[0] : visible.length === 1 ? visible[0] : null;
    const restricted = v => v.ended || v.seeking || v.mediaKeys || v.srcObject ||
      v.duration === Infinity || v.duration === -Infinity;
    const duration = v?.duration, position = v?.currentTime;
    // A failed HTML player can still identify a public TikTok post. The
    // downloader only needs the permalink. Never guess a time or video ID.
    // MediaError 2/3/4 = network, decode and unsupported source. A failed
    // <source> list may instead leave NETWORK_NO_SOURCE with no MediaError.
    const playbackError = v => v.error ? [2,3,4].includes(v.error.code) :
      v.networkState === 3 && v.readyState === 0 &&
      (v.hasAttribute('src') || v.querySelectorAll('source[src]').length > 0);
    const failed = tt(page) && v && playbackError(v);
    // A site-rendered retry overlay can outlive the player's MediaError.
    // An unready player still needs the actual visible message on its card.
    const unready = tt(page) && v && !failed && !v.error && v.readyState < 2;
    if (!v) {
      if (!tt(page) || visible.length) return null;
    } else {
      if (restricted(v) || (tt(page) && v.closest(live))) return null;
      if (failed || unready) {
        if (visible.length !== 1) return null;
      } else if (v.error || v.readyState < 2 || !(v.videoWidth > 0 && v.videoHeight > 0) ||
                 !Number.isFinite(duration) || !Number.isFinite(position) ||
                 duration <= 0 || position < 0 || position > duration) return null;
    }

    if (yt(page)) {
      const shorts = /^\/shorts\/([a-zA-Z0-9_-]{11})\/?$/.exec(page.pathname);
      const ids = page.searchParams.getAll('v');
      const id = shorts ? shorts[1] : page.pathname === '/watch' && ids.length === 1 ? ids[0] : '';
      if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;
      if (!v.matches('video.html5-main-video') ||
          !v.closest('#movie_player,.html5-video-player') ||
          v.closest('.ad-showing,.ad-interrupting,.ytp-ad-player-overlay,[is-ad]')) return null;
      // A stale watch page or neighboring Short can coexist with the new route
      // while the player transitions. Require the nearest available ID to agree.
      const owner = v.closest('[video-id],[data-video-id]');
      if (owner && (owner.getAttribute('video-id') || owner.getAttribute('data-video-id')) !== id) return null;
      if (shorts) {
        const reel = v.closest('ytd-reel-video-renderer,ytm-reel-item-renderer');
        if (reel && !reel.hasAttribute('is-active') && !reel.hasAttribute('active')) return null;
      }
      return { id, duration, position };
    }

    const canonical = u => {
      if (!tt(u)) return null;
      const m = /^\/@([a-zA-Z0-9_.]{1,24})\/video\/([1-9][0-9]{0,19})\/?$/.exec(u.pathname);
      return m ? { author: m[1], id: m[2] } : null;
    };
    const same = (a, b) => a.id === b.id && a.author.toLowerCase() === b.author.toLowerCase();
    const direct = canonical(page);
    if ((!direct && page.pathname.includes('/video/')) ||
        /\/(?:live|photo)(?:\/|$)/i.test(page.pathname)) return null;
    const recovered = clip => ({ ...clip, playbackError: true, duration: 0, position: 0 });
    // Feed cards do not always link to their permalink. Only pair a public
    // item ID on the player's own ancestor chain with a dedicated author link.
    // A mention in a caption, a profile ID or an unrelated number is not one.
    const resolve = (owner, node, link) => {
      if (link && direct && !same(link, direct)) return null;
      const clip = link || direct;
      if (!owner) return link || (all.length === 1 && direct);
      const ids = new Set();
      for (let n = node; n && owner.contains(n); n = n.parentElement) {
        for (const attr of ['data-item-id','data-video-id','data-aweme-id']) {
          const value = n.getAttribute(attr);
          if (value) ids.add(value);
        }
        const item = /^(?:feed-item|recommend-list-item|video-container|xgwrapper(?:-[0-9]{1,5})?)[-_]([1-9][0-9]{14,19})$/.exec(n.getAttribute('id') || '');
        if (item) ids.add(item[1]);
        if (n === owner) break;
      }
      const [id] = ids;
      if (ids.size > 1 || (id && (!/^[1-9][0-9]{0,19}$/.test(id) || (clip && id !== clip.id)))) return null;
      const authors = '[data-e2e="video-author-avatar"],[data-e2e="video-author-uniqueid"],' +
                      '[data-e2e="video-author"],[data-e2e="video-author-name"],[data-e2e="browse-username"],' +
                      '[data-e2e="browse-user-avatar"],[data-e2e="feed-user-name"],[data-e2e="feed-user-avatar"]';
      let author = null;
      for (const a of owner.querySelectorAll('a[href]')) {
        const card = a.closest(cards);
        const label = a.closest(authors);
        if ((card && card !== owner) ||
            a.closest('[data-e2e="video-desc"],[data-e2e*="comment"],[contenteditable="true"]') ||
            !((label && owner.contains(label)) || a.querySelectorAll(authors).length)) continue;
        const u = new URL(a.getAttribute('href'), page);
        const m = tt(u) && /^\/@([a-zA-Z0-9_.]{1,24})\/?$/.exec(u.pathname);
        if (!m) continue;
        const expected = author || clip?.author;
        if (expected && expected.toLowerCase() !== m[1].toLowerCase()) return null;
        author = m[1];
      }
      if (link) return link;
      if (direct) return all.length <= 1 || id ? direct : null;
      return author && id && id.length >= 15 ? { author, id } : null;
    };
    if (!v || unready) {
      // TikTok can replace the video with a retry message. Look only inside
      // visible player boxes. Never infer the post from a bare route, a
      // caption, page-wide text or metadata from a neighboring feed item.
      const boxes = cards + ',' + players + ',[data-e2e="video-detail"]';
      const errorBox = '[data-e2e="video-error"],[data-e2e="video-player-error"],' +
                       '[class*="VideoError"],[class*="PlayerError"]';
      const notices = errorBox + ',[role="alert"],[class*="Error"],[class*="error"]';
      const unrelated = 'a[href],button,[data-e2e="video-desc"],[data-e2e="browse-video-desc"],' +
                        '[data-e2e*="comment"],[contenteditable="true"]';
      const message = /^we['’]re having trouble playing this video\.\s*please refresh and try again\.(?:\s*(?:refresh|retry|try again))?$/i;
      const owners = new Map();
      // Only a detail URL can identify a player entirely replaced by its
      // error component. A feed always needs its own surrounding post.
      const selector = direct && !all.length ? boxes + ',' + errorBox : boxes;
      for (const box of document.querySelectorAll(selector)) {
        const standalone = !box.closest(boxes);
        const hit = standalone ? center(box, 8, 8) : center(box);
        if (!hit || !box.contains(hit)) continue;
        const candidates = new Set(standalone ? [box] : box.querySelectorAll(notices));
        for (let n = hit; n && n !== box && !n.matches(boxes); n = n.parentElement)
          candidates.add(n);
        for (const marker of candidates) {
          const target = center(marker, 8, 8);
          if (!target || !marker.contains(target) || target.closest(unrelated) ||
              !message.test((marker.innerText || '').replace(/\s+/g, ' ').trim())) continue;
          if (marker.closest(live)) return null;
          owners.set(marker.closest(cards) || marker.closest(players) || box, marker);
        }
        // A hidden failed video may still be attached under the visible
        // player on a detail route. Do not apply this shortcut to feeds.
        if (direct && box.matches(players)) {
          const local = box.querySelectorAll('video');
          if (local.length === 1 && playbackError(local[0])) owners.set(box.closest(cards) || box, local[0]);
        }
      }
      if (owners.size !== 1) return null;
      const [[owner, marker]] = owners;
      const remaining = owner.querySelectorAll('video');
      if (remaining.length > 1 || owner.closest(live) || (v && remaining[0] !== v)) return null;
      for (const hidden of remaining) {
        if (restricted(hidden) || hidden.closest(live) ||
            (!playbackError(hidden) && (hidden.error || hidden.readyState >= 2))) return null;
      }
      let clip = null;
      for (const a of owner.querySelectorAll('a[href*="/video/"]')) {
        if (a.closest(cards) && a.closest(cards) !== owner) continue;
        const link = canonical(new URL(a.getAttribute('href'), page));
        if (!link) continue;
        if (clip && !same(clip, link)) return null;
        clip = link;
      }
      const post = resolve(owner, remaining[0] || marker, clip);
      return post ? recovered(post) : null;
    }
    const card = v.closest(cards);
    let nearest = null;
    // Never cross a card boundary, inspect adjacent posts, or match the first
    // link on the page. A video directly inside a permalink is also supported.
    const own = v.closest('a[href]');
    if (own) nearest = canonical(new URL(own.getAttribute('href'), page));
    for (let p = v.parentElement; !nearest && p && p !== document.body && p !== document.documentElement;
         p = p.parentElement) {
      if (p.querySelectorAll('video').length !== 1) break;
      if (!card && !p.matches('[data-e2e="video-detail"],[data-e2e="video-container"],[data-e2e="browse-video"],[data-e2e="feed-video"]')) continue;
      for (const a of p.querySelectorAll('a[href*="/video/"]')) {
        if (a.closest(cards) !== card) continue;
        const link = canonical(new URL(a.getAttribute('href'), page));
        if (!link) continue;
        if (nearest && !same(nearest, link)) return null;
        nearest = link;
      }
      if (p === card) break;
    }
    const clip = resolve(card || v.closest(players), v, nearest);
    if (!clip) return null;
    if (failed) return recovered(clip);
    return { ...clip, duration, position };
  } catch { return null; }
})()"#;

#[cfg(not(prism_core))]
struct Pending {
    token: u64,
    attempt: u32,
    browser_id: i32,
    message_id: i32,
    start: Instant,
    // Retain the exact main-frame URL locally only until this request finishes.
    document: String,
    _registration: Registration,
}

#[cfg(not(prism_core))]
thread_local! {
    static PENDING: RefCell<HashMap<u32, Pending>> = Default::default();
}

#[cfg(not(prism_core))]
pub(crate) fn current_document(tab: u32, browser: &Browser) -> Option<String> {
    if !ui::active_web_tab(tab)
        || !ui::NET_ON.load(Ordering::SeqCst)
        || browser.is_valid() != 1
    {
        return None;
    }
    let frame = browser.main_frame()?;
    if frame.is_main() != 1 {
        return None;
    }
    let url = CefString::from(&frame.url()).to_string();
    // The TikTok feed can keep loading subframes after a post has appeared.
    // Re-check the active main document on the async reply instead of waiting
    // on every unrelated frame to finish loading.
    if media::site(&url)? != "tiktok" && browser.is_loading() != 0 {
        return None;
    }
    Some(url)
}

#[cfg(not(prism_core))]
pub fn cancel(tab: u32) {
    let pending = PENDING.with(|p| p.borrow_mut().remove(&tab));
    if let Some(p) = pending {
        let attempt = p.attempt;
        drop(p);
        media::probed(tab, attempt, None);
    }
}

#[cfg(not(prism_core))]
pub fn probe(tab: u32, browser: &Browser, attempt: u32) {
    cancel(tab);
    if start(tab, browser, attempt).is_none() {
        media::probed(tab, attempt, None);
    }
}

#[cfg(not(prism_core))]
fn start(tab: u32, browser: &Browser, attempt: u32) -> Option<()> {
    let document = current_document(tab, browser)?;
    let host = browser.host()?;
    let mut params = dictionary_value_create()?;
    if params.set_string(
        Some(&CefString::from("expression")),
        Some(&CefString::from(MEDIA_EXPRESSION)),
    ) != 1
        || params.set_bool(Some(&CefString::from("returnByValue")), 1) != 1
        || params.set_bool(Some(&CefString::from("silent")), 1) != 1
        || params.set_bool(Some(&CefString::from("allowUnsafeEvalBlockedByCSP")), 0) != 1
    {
        return None;
    }
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    let mut observer = MediaObserver::new(tab, token);
    let registration = host.add_dev_tools_message_observer(Some(&mut observer))?;
    let mut timer = MediaExpiry::new(tab, token);
    if post_delayed_task(ThreadId::UI, Some(&mut timer), TIMEOUT_MS) == 0 {
        return None;
    }
    let start = Instant::now();
    let message_id = host.execute_dev_tools_method(
        0,
        Some(&CefString::from("Runtime.evaluate")),
        Some(&mut params),
    );
    if message_id <= 0 {
        return None;
    }
    let pending = Pending {
        token,
        attempt,
        browser_id: browser.identifier(),
        message_id,
        start,
        document,
        _registration: registration,
    };
    PENDING.with(|p| p.borrow_mut().insert(tab, pending));
    Some(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    id: String,
    author: Option<String>,
    duration: f64,
    position: f64,
    #[serde(default, rename = "playbackError")]
    playback_error: bool,
}

fn youtube_id(document: &str) -> Option<&str> {
    let path = document
        .split_once("://")?
        .1
        .split_once('/')?
        .1
        .split('#')
        .next()?;
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    if let Some(short) = route.strip_prefix("shorts/") {
        return Some(short.strip_suffix('/').unwrap_or(short));
    }
    if route != "watch" {
        return None;
    }
    let mut vids = query.split('&').filter_map(|pair| pair.strip_prefix("v="));
    let first = vids.next()?;
    vids.next().is_none().then_some(first)
}

pub(crate) fn parse_result(document: &str, bytes: &[u8]) -> Option<Video> {
    // All JavaScript replies are untrusted. Do not accept a URL, a stream
    // location, an opaque media object, extra fields or unbounded numbers.
    if bytes.len() > 1024 {
        return None;
    }
    let mut data = serde_json::from_slice::<serde_json::Value>(bytes).ok()?;
    if data.get("exceptionDetails").is_some() || data["result"]["type"] != "object" {
        return None;
    }
    let meta: Metadata =
        serde_json::from_value(data.get_mut("result")?.get_mut("value")?.take()).ok()?;
    let Metadata {
        id,
        author,
        duration,
        position,
        playback_error,
    } = meta;
    let provider = media::site(document)?;
    if playback_error {
        if provider != "tiktok" || duration != 0.0 || position != 0.0 {
            return None;
        }
    } else if !duration.is_finite()
        || duration <= 0.0
        || !position.is_finite()
        || position < 0.0
        || position > duration
    {
        return None;
    }
    let url = match provider {
        "youtube" => {
            if author.is_some()
                || id.len() != 11
                || !id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                || youtube_id(document)? != id.as_str()
            {
                return None;
            }
            format!("https://www.youtube.com/watch?v={id}")
        }
        "tiktok" => {
            let author = author?;
            if !(1..=24).contains(&author.len())
                || !author
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.'))
                || !(1..=20).contains(&id.len())
                || id.starts_with('0')
                || !id.bytes().all(|c| c.is_ascii_digit())
            {
                return None;
            }
            let path = document
                .split(['?', '#'])
                .next()?
                .split_once("://")?
                .1
                .split_once('/')?
                .1;
            let canonical = format!("@{author}/video/{id}");
            if playback_error
                && path.split('/').any(|part| {
                    part.eq_ignore_ascii_case("live") || part.eq_ignore_ascii_case("photo")
                })
            {
                return None;
            }
            if path.contains("/video/")
                && !path.trim_end_matches('/').eq_ignore_ascii_case(&canonical)
            {
                return None;
            }
            format!("https://www.tiktok.com/{canonical}")
        }
        _ => return None,
    };
    Some(Video {
        url,
        duration,
        position,
        playback_error,
    })
}

#[cfg(not(prism_core))]
wrap_dev_tools_message_observer! {
    struct MediaObserver { tab: u32, token: u64 }
    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(
            &self, browser: Option<&mut Browser>, message_id: i32,
            success: i32, result: Option<&[u8]>,
        ) {
            let Some(b) = browser else { return };
            let (tab, token, id) = (self.tab, self.token, b.identifier());
            let pending = PENDING.with(|slot| {
                let mut map = slot.borrow_mut();
                let p = map.get(&tab)?;
                if p.token != token || p.message_id != message_id || p.browser_id != id {
                    return None;
                }
                map.remove(&tab)
            });
            let Some(p) = pending else { return };
            let video = if success == 1 && p.start.elapsed() < Duration::from_millis(TIMEOUT_MS as u64)
                && current_document(tab, b).as_deref() == Some(p.document.as_str()) {
                result.and_then(|bytes| parse_result(&p.document, bytes))
            } else { None };
            let attempt = p.attempt;
            drop(p);
            media::probed(tab, attempt, video);
        }
    }
}

#[cfg(not(prism_core))]
wrap_task! {
    struct MediaExpiry { tab: u32, token: u64 }
    impl Task {
        fn execute(&self) {
            if PENDING.with(|p| p.borrow().get(&self.tab).is_some_and(|v| v.token == self.token)) {
                cancel(self.tab);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reply(value: serde_json::Value) -> Vec<u8> {
        serde_json::to_vec(&json!({"result":{"type":"object", "value":value}})).unwrap()
    }

    #[test]
    fn validates_youtube_id_against_native_location() {
        let response = reply(json!({"id":"x7_04ks-Wp8","duration":20.5,"position":1.125}));
        let canonical = "https://www.youtube.com/watch?v=x7_04ks-Wp8";
        for document in [
            "https://www.youtube.com/watch?list=foo&v=x7_04ks-Wp8&t=13#other",
            "https://www.youtube.com/shorts/x7_04ks-Wp8?si=tracking",
        ] {
            let video = parse_result(document, &response).unwrap();
            assert_eq!(video.url, canonical);
            assert_eq!(video.duration, 20.5);
            assert_eq!(video.position, 1.125);
        }
        for document in [
            "https://www.youtube.com/watch?v=x7_04ks-Wp9",
            "https://www.youtube.com/watch?v=x7_04ks-Wp8&v=x7_04ks-Wp9",
            "https://www.youtube.com/shorts/x7_04ks-Wp8/other",
            "https://www.youtube.com.evil.example/watch?v=x7_04ks-Wp8",
            "https://foo@www.youtube.com/watch?v=x7_04ks-Wp8",
            "http://www.youtube.com/watch?v=x7_04ks-Wp8",
        ] {
            assert!(parse_result(document, &response).is_none());
        }
    }

    #[test]
    fn tiktok_preserves_large_integer_id_and_rejects_mismatches() {
        let response = reply(json!({"author":"video.editor", "id":"7512345678901234567",
                                     "duration":19, "position":0}));
        let video = parse_result("https://www.tiktok.com/foryou", &response).unwrap();
        assert_eq!(
            video.url,
            "https://www.tiktok.com/@video.editor/video/7512345678901234567"
        );
        assert!(
            parse_result(
                "https://www.tiktok.com/@other/video/7512345678901234567",
                &response
            )
            .is_none()
        );
        assert!(
            parse_result(
                "https://www.tiktok.com/@video.editor/video/7512345678901234568",
                &response
            )
            .is_none()
        );
    }

    #[test]
    fn playback_error_is_scoped_to_untimed_tiktok_posts() {
        let failed = json!({"id":"7512345678901234567", "author":"video.editor",
                            "playbackError":true, "duration":0, "position":0});
        let document = "https://www.tiktok.com/foryou";
        let response = reply(failed.clone());
        let video = parse_result(document, &response).unwrap();
        assert!(video.playback_error);
        assert_eq!(
            video.url,
            "https://www.tiktok.com/@video.editor/video/7512345678901234567"
        );
        for path in [
            "@other/video/12",
            "live",
            "@video.editor/live",
            "@video.editor/photo/12",
        ] {
            assert!(parse_result(&format!("https://www.tiktok.com/{path}"), &response).is_none());
        }
        for (key, value) in [
            ("duration", json!(10)),
            ("position", json!(1)),
            ("playbackError", json!(false)),
            ("playbackError", json!("true")),
        ] {
            let mut changed = failed.clone();
            changed[key] = value;
            assert!(parse_result(document, &reply(changed)).is_none());
        }
        let youtube =
            reply(json!({"id":"x7_04ks-Wp8","duration":0,"position":0,"playbackError":true}));
        assert!(parse_result("https://www.youtube.com/watch?v=x7_04ks-Wp8", &youtube).is_none());
    }

    #[test]
    fn untrusted_replies_cannot_supply_urls_or_invalid_times() {
        let document = "https://www.tiktok.com/foryou";
        for value in [
            json!({"author":"a/../b", "id":"123", "duration":1, "position":0}),
            json!({"author":"ab", "id":"123?key", "duration":1, "position":0}),
            json!({"author":"ab", "id":"123", "duration":1, "position":0, "url":"https://example.org"}),
            json!({"author":"ab", "id":"123", "duration":0, "position":0}),
            json!({"author":"ab", "id":"123", "duration":1, "position":-1}),
            json!({"author":"ab", "id":"123", "duration":1, "position":2}),
            json!({"author":"ab", "id":123, "duration":1, "position":0}),
            json!(null),
        ] {
            assert!(parse_result(document, &reply(value)).is_none());
        }
        assert!(parse_result(document, &[0; 1025]).is_none());
    }
}
