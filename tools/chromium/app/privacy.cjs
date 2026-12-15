'use strict';

// Local baseline for empty/stale filter caches. Match DNS labels, never a
// substring of a referrer, a query parameter or an arbitrary request body.
// These hosts are blocked when another site loads them. Their own websites
// and dashboards (Google Analytics, Sentry, Mixpanel, TikTok Ads) still work.
const trackers = [
  'google-analytics.com', 'analytics.google.com', 'googletagmanager.com',
  'googlesyndication.com', 'googleadservices.com', 'doubleclick.net',
  'doubleclick.com', 'googletagservices.com', 'ads-twitter.com',
  'business-api.tiktok.com', 'ads.tiktok.com', 'byteoversea.net',
  'clarity.ms', 'app-measurement.com',
  'scorecardresearch.com', 'hotjar.com', 'hotjar.io', 'fullstory.com', 'sentry.io',
  'mixpanel.com', 'amplitude.com', 'segment.io', 'segment.com', 'posthog.com',
  'bugsnag.com', 'snap.licdn.com', 'sc-analytics.appspot.com',
];
// Pure telemetry hosts, blocked even on their own site.
const telemetry = [
  'pagead2.google.com', 'pixel.facebook.com', 'analytics.twitter.com',
  'analytics.tiktok.com', 'log.tiktokv.com', 'mon.tiktokv.com', 'mcs.tiktokv.com',
  'bat.bing.com', 'events.data.microsoft.com', 'spade.twitch.tv',
];
const youtube = ['youtube.com','youtu.be','youtube-nocookie.com'];
const host = url => url.hostname.toLowerCase().replace(/\.+$/, '');
const under = (name, root) => name === root || name.endsWith('.' + root);
const matches = (name, names) => names.some(root => under(name, root));

function trackingPath(name, url) {
  let path;
  try { path = decodeURIComponent(url.pathname).toLowerCase().replace(/\/+/g, '/'); }
  catch { path = url.pathname.toLowerCase(); }
  if (matches(name, youtube) || under(name, 'youtubei.googleapis.com')) {
    // Watch time and playback reports stay: YouTube needs them for watch
    // history, resume positions and view counts.
    return /^\/(?:api\/stats\/(?:qoe|ads|atr)|ptracking|pagead|youtubei\/v\d+\/log_event|attribution_tracking)(?:\/|$)/.test(path);
  }
  if (matches(name, ['tiktok.com','tiktokv.com','byteoversea.com'])) {
    return /^(?:mon|mcs|log|analytics|telemetry|applog)(?:[-.])/.test(name) ||
      /^\/(?:monitor_browser|monitor_web|service\/2\/app_log|api\/analytics|web\/report)(?:\/|$)/.test(path);
  }
  if (matches(name, ['facebook.com','instagram.com'])) {
    return /^\/(?:tr|ajax\/bz|logging_client_events|api\/v1\/logging_client_events)(?:\/|$)/.test(path);
  }
  // The Facebook pixel. Its login and embed SDK on the same host loads.
  if (under(name, 'facebook.net')) return /\/(?:fbevents\.js|signals\/|tr\/?$)/.test(path);
  if (matches(name, ['x.com','twitter.com'])) return /^\/(?:i\/api\/1\.1\/)?jot\//.test(path);
  if (under(name, 'google.com')) return /^\/(?:gen_204|generate_204|pagead|g\/collect|ccm\/collect)(?:\/|$)/.test(path);
  return false;
}

const soundCloudOrigins = new Set(['https://soundcloud.com','https://www.soundcloud.com','https://secure.soundcloud.com']);
function soundCloudPage(address) {
  const u=URL.parse(address);
  return !!u && u.protocol==='https:' && !u.username && !u.password && soundCloudOrigins.has(u.origin);
}
// Only these two first-party endpoints can use a temporary, user-selected
// tracker exception. Other endpoints and threat decisions stay blocked.
function verificationRequest({url,kind,method}) {
  if (url.origin!=='https://dwt.soundcloud.com' || url.username || url.password) return false;
  return kind==='script' && method==='GET' && url.pathname==='/tags.js' ||
    kind==='xhr' && (method==='POST'||method==='OPTIONS') && url.pathname==='/js/';
}
// Only the SoundCloud player may contact its Widevine license service.
// Chromium and the page own the exchange. Shield never needs the payload.
function soundCloudLicense({url,kind,method}) {
  return kind==='xhr' && (method==='POST' || method==='OPTIONS') &&
    url?.protocol==='https:' && url.origin==='https://license.media-streaming.soundcloud.cloud' &&
    !url.username && !url.password && url.pathname==='/playback/widevine';
}
// Built-in baseline only: known tracker hosts, first-party telemetry paths
// and beacons. Ordinary third-party requests (CDNs, sign-in providers, bot
// checks, embeds, audio hosts) go to the Rust ad, tracker and threat lists
// instead of being cut off here, so sites work like in a normal browser.
function privacyBlock(url, source, kind) {
  // A page the user opens is never blocked here. The threat list still is.
  if (kind === 'document') return null;
  const name = host(url);
  if (kind === 'ping' || matches(name, telemetry) || trackingPath(name, url)) return 'tracker';
  const root = trackers.find(item => under(name, item));
  if (!root) return null;
  // Open on the tracker company's own site, for example a Sentry dashboard.
  const page = URL.parse(source || '');
  return page && under(host(page), root) ? null : 'tracker';
}

// Bot protection that sites need before they accept a sign-in, a like or a
// comment (DataDome and its challenge pages). Ad and tracker lists sometimes
// match these. They are never skipped by the threat list.
function siteCheck(request) {
  const url = request?.url;
  if (!url || url.protocol !== 'https:' || url.username || url.password) return false;
  // dwt.soundcloud.com is SoundCloud's own DataDome endpoint. Without it
  // SoundCloud answers likes, reposts and comments with 403 Forbidden.
  return verificationRequest(request) ||
    ['dwt.soundcloud.com', 'datadome.co', 'captcha-delivery.com'].some(root => under(host(url), root));
}

module.exports = { privacyBlock, siteCheck, soundCloudPage, soundCloudLicense, verificationRequest };
