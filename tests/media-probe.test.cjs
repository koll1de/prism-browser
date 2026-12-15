'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rust = fs.readFileSync(path.join(__dirname, '../crates/prism/src/media_probe.rs'), 'utf8');
const src = rust.match(/const MEDIA_EXPRESSION: &str = r#"([\s\S]*?)"#;/);
assert.ok(src, 'Use the actual native read-only probe');
const probe = new vm.Script(src[1], { filename: 'media-probe.js' });
const id = 'x7_04ks-Wp8';
const clip = '7512345678901234567';
const watch = 'https://www.youtube.com/watch?v=' + id;
const feed = 'https://www.tiktok.com/foryou';
const post = '/@video.editor/video/' + clip;
const timing = { duration: 17.625, position: 4.25 };

// A tiny DOM double with only the selectors and player metadata under test.
// It intentionally omits player state mutation methods and network access.
class Element {
  constructor(parent, selectors = [], attributes = {}) {
    this.parentElement = parent;
    this.children = [];
    parent?.children.push(this);
    this.selectors = new Set(selectors);
    this.attributes = attributes;
  }
  getAttribute(name) { return this.attributes[name] ?? null; }
  hasAttribute(name) { return name in this.attributes; }
  matches(query) { return query.split(',').some(s => this.selectors.has(s.trim())); }
  closest(query) {
    for (let node = this; node; node = node.parentElement) if (node.matches(query)) return node;
    return null;
  }
  querySelectorAll(query) {
    return this.children.flatMap(n => [...(n.matches(query) ? [n] : []), ...n.querySelectorAll(query)]);
  }
  contains(other) {
    for (let n = other; n; n = n.parentElement) if (n === this) return true;
    return false;
  }
}

function page(href = watch) {
  const window = { location: { href } };
  window.top = window;
  const document = new Element(null);
  document.documentElement = new Element(document, ['html']);
  document.body = new Element(document.documentElement, ['body']);
  document.visibilityState = 'visible';
  document.elementFromPoint = (x, y) => document.querySelectorAll('video').find(v => {
    const r = v.getBoundingClientRect();
    return r.left <= x && r.right > x && r.top <= y && r.bottom > y;
  });
  const context = { window, document, URL, innerWidth: 1200, innerHeight: 800 };
  function addVideo({ x = 340, y = 40, width = 400, height = 720, paused = false,
                       link = undefined, youtube = false } = {}) {
    const card = new Element(document.body, youtube ? ['ytd-watch-flexy'] : ['article']);
    const player = new Element(card, youtube ? ['#movie_player'] : ['[data-e2e="feed-video"]']);
    const v = new Element(player, youtube ? ['video', 'video.html5-main-video'] : ['video']);
    Object.assign(v, {
      isConnected: true, paused, ended: false, seeking: false, error: null, readyState: 4,
      duration: timing.duration, currentTime: timing.position, videoWidth: 1920, videoHeight: 1080,
      mediaKeys: null, srcObject: null,
      getBoundingClientRect: () => ({ top: y, left: x, width, height, bottom: y + height, right: x + width }),
      checkVisibility: () => true,
    });
    if (link !== undefined) anchor(card, link);
    return { card, player, v };
  }
  function run() {
    const result = probe.runInNewContext(context, {
      timeout: 500, contextCodeGeneration: { strings: false, wasm: false },
    });
    return result === null ? null : { ...result };
  }
  return { context, document, window, addVideo, run };
}

function anchor(parent, href) {
  const tags = ['a[href]'];
  if (href.includes('/video/')) tags.push('a[href*="/video/"]');
  return new Element(parent, tags, { href });
}

test('reads the main YouTube video and strips playlist, time, and tracking parameters', () => {
  const p = page(watch + '&list=playlist&t=18&si=tracking');
  p.addVideo({ youtube: true });
  assert.deepEqual(p.run(), { id, ...timing });
});

test('accepts a single paused Short and only emits its ID and timing', () => {
  const p = page('https://m.youtube.com/shorts/' + id + '?si=tracking');
  const { card } = p.addVideo({ youtube: true, paused: true });
  card.selectors.add('ytd-reel-video-renderer');
  card.attributes['is-active'] = '';
  assert.deepEqual(p.run(), { id, ...timing });
});

test('requires player and route IDs to agree', () => {
  const p = page();
  const { card } = p.addVideo({ youtube: true });
  card.selectors.add('[video-id]');
  card.attributes['video-id'] = 'SOMETHING01';
  assert.equal(p.run(), null);
  card.attributes['video-id'] = id;
  assert.deepEqual(p.run(), { id, ...timing });
});

test('rejects inactive Shorts and ad playback', () => {
  const p = page('https://www.youtube.com/shorts/' + id);
  const { card, player } = p.addVideo({ youtube: true });
  card.selectors.add('ytd-reel-video-renderer');
  assert.equal(p.run(), null);
  card.attributes.active = '';
  player.selectors.add('.ad-showing');
  assert.equal(p.run(), null);
});

test('accepts a TikTok detail route with one visible player and no link', () => {
  const p = page('https://www.tiktok.com' + post + '?lang=en');
  p.addVideo();
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
});

function failure(v, code = 4) {
  Object.assign(v, { error: { code }, paused: true, readyState: 0,
    duration: NaN, currentTime: 0, videoWidth: 0, videoHeight: 0 });
}

const failedPost = { author: 'video.editor', id: clip, playbackError: true, duration: 0, position: 0 };

function authorLink(card, href = '/@video.editor?lang=en') {
  const a = anchor(card, href);
  new Element(a, ['[data-e2e="video-author-uniqueid"]']);
  return a;
}

for (const [attribute, value] of Object.entries({
  'data-item-id': clip, 'data-video-id': clip, 'data-aweme-id': clip, id: 'feed-item-' + clip,
})) {
  test('pairs ' + attribute + ' with a dedicated public author link on the current card', () => {
    const p = page(feed);
    const { card, v } = p.addVideo();
    card.attributes[attribute] = value;
    authorLink(card);
    anchor(card, '/@unrelated');
    assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
    failure(v);
    assert.deepEqual(p.run(), failedPost);
  });
}

test('requires a single trusted author and item ID on the same post', () => {
  const p = page(feed);
  const { card, player } = p.addVideo();
  player.attributes['data-video-id'] = clip;
  authorLink(new Element(card, ['article']));
  authorLink(p.document.body);
  authorLink(card, 'https://www.tiktok.com.evil.example/@other');
  anchor(card, '/@mention');
  assert.equal(p.run(), null);
  authorLink(card);
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
  card.attributes['data-item-id'] = '7512345678901234568';
  assert.equal(p.run(), null);
  delete card.attributes['data-item-id'];
  authorLink(card, '/@other');
  assert.equal(p.run(), null);
});

test('rejects anonymous numbers, small counters and unrelated IDs on a visible feed card', () => {
  const p = page(feed);
  const { card } = p.addVideo();
  authorLink(card);
  card.attributes.id = 'some-widget-' + clip;
  card.attributes['data-user-id'] = clip;
  assert.equal(p.run(), null);
  card.attributes['data-item-id'] = '1234';
  assert.equal(p.run(), null);
});

test('a failed canonical player can coexist with offscreen preloads if its item ID agrees', () => {
  const p = page('https://www.tiktok.com' + post);
  p.addVideo({ y: -740 });
  const { v, card, player } = p.addVideo();
  failure(v);
  p.addVideo({ y: 845 });
  authorLink(card);
  assert.equal(p.run(), null);
  player.attributes['data-video-id'] = clip;
  assert.deepEqual(p.run(), failedPost);
  player.attributes['data-video-id'] = '7512345678901234568';
  assert.equal(p.run(), null);
});

test('a player wrapper item ID and a same-post avatar link can identify the author', () => {
  const p = page(feed);
  const { card, player } = p.addVideo();
  player.attributes.id = 'xgwrapper-2-' + clip;
  const avatar = anchor(card, '/@video.editor');
  avatar.selectors.add('[data-e2e="video-author-avatar"]');
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
  avatar.selectors.add('[data-e2e="video-desc"]');
  assert.equal(p.run(), null);
});

test('discards a stale permalink when its owner or item ID conflicts', () => {
  const p = page(feed);
  const { card, v } = p.addVideo({ link: post });
  failure(v);
  card.attributes['data-video-id'] = '7512345678901234568';
  assert.equal(p.run(), null);
  card.attributes['data-video-id'] = clip;
  authorLink(card, '/@someone_else');
  assert.equal(p.run(), null);
});

// Model TikTok replacing or hiding <video> under a visible retry notice.
function retryPost(p, { x = 340, y = 40, link, hide = false } = {}) {
  const { card, player, v } = p.addVideo({ x, y, link });
  if (hide) {
    failure(v);
    v.checkVisibility = () => false;
  } else {
    player.children = [];
    v.isConnected = false;
  }
  const marker = new Element(player, ['[class*="Error"]']);
  marker.innerText = "We're having trouble playing this video. Please refresh and try again.";
  player.innerText = marker.innerText;
  card.innerText = marker.innerText;
  for (const n of [card, player, marker]) {
    n.isConnected = true;
    n.checkVisibility = () => true;
    n.getBoundingClientRect = v.getBoundingClientRect;
  }
  marker.getBoundingClientRect = () => ({ top: y + 330, left: x + 40, width: 320, height: 60,
    bottom: y + 390, right: x + 360 });
  const prev = p.document.elementFromPoint;
  p.document.elementFromPoint = (px, py) => {
    const r = marker.getBoundingClientRect();
    return r.left <= px && px < r.right && r.top <= py && py < r.bottom ? marker : prev(px, py);
  };
  return { card, player, v, marker };
}

test('recovers the current detail permalink after the player was replaced with a retry message', () => {
  const p = page('https://www.tiktok.com' + post + '?lang=en');
  const { marker } = retryPost(p);
  marker.innerText = 'We’re having trouble playing this video.\nPlease refresh and try again.\nRefresh';
  Object.defineProperty(p.document.body, 'innerText', { get() { throw Error('body read'); } });
  assert.deepEqual(p.run(), failedPost);
});

test('a standalone player-error component requires the current canonical detail URL', () => {
  const p = page('https://www.tiktok.com' + post);
  const { marker } = retryPost(p);
  marker.parentElement = p.document.body;
  p.document.body.children = [marker];
  marker.selectors.add('[data-e2e="video-player-error"]');
  assert.deepEqual(p.run(), failedPost);
  p.window.location.href = feed;
  anchor(p.document.body, post);
  assert.equal(p.run(), null);
});

test('recovers only the visible feed card displaying the retry message', () => {
  const p = page(feed);
  retryPost(p, { y: -740, link: '/@prev/video/7190000000000000001' });
  const { card } = retryPost(p, { link: post + '?tracking=unused' });
  anchor(card, post);
  retryPost(p, { y: 845, link: '/@next/video/7190000000000000002' });
  assert.deepEqual(p.run(), failedPost);
});

test('accepts a failed hidden player on a feed with an explicit visible retry message', () => {
  const p = page(feed);
  retryPost(p, { link: post, hide: true });
  assert.deepEqual(p.run(), failedPost);
});

test('derives the post for a retry message without a video element or a direct link', () => {
  const p = page(feed);
  const { card, player } = retryPost(p);
  player.attributes['data-item-id'] = clip;
  authorLink(card);
  assert.deepEqual(p.run(), failedPost);
});

test('a retry notice can cover an unready visible player without a MediaError', () => {
  const p = page(feed);
  const { card, v, marker } = retryPost(p, { hide: true });
  card.attributes['data-item-id'] = clip;
  authorLink(card);
  v.checkVisibility = () => true;
  v.error = null;
  v.paused = false;
  for (const ready of [0, 1]) {
    v.readyState = ready;
    assert.deepEqual(p.run(), failedPost);
  }
  marker.innerText = 'Loading';
  assert.equal(p.run(), null);
});

test('a different card’s retry overlay cannot identify an unready visible player', () => {
  const p = page(feed);
  const { v } = p.addVideo({ x: 30 });
  v.readyState = 0;
  retryPost(p, { x: 650, link: post });
  assert.equal(p.run(), null);
});

test('a visible detail player with a hidden media failure still identifies the post', () => {
  const p = page('https://www.tiktok.com' + post);
  const { marker, card, player, v } = retryPost(p, { hide: true });
  marker.innerText = card.innerText = player.innerText = 'Try again';
  assert.deepEqual(p.run(), failedPost);
  v.error = null;
  assert.equal(p.run(), null);
});

test('requires a link inside the same failed feed item and never uses an unrelated link', () => {
  const p = page(feed);
  const { card } = retryPost(p);
  anchor(p.document.body, post);
  anchor(new Element(card, ['article']), post);
  p.addVideo({ y: 890, link: post });
  assert.equal(p.run(), null);
});

test('rejects stale routes, blocked content and untrusted pages showing an error', () => {
  for (const href of [watch, 'https://www.tiktok.com.example.com' + post,
                      'https://www.tiktok.com/@other/video/7512345678901234568',
                      'https://www.tiktok.com/@video.editor/live',
                      'https://www.tiktok.com/@video.editor/photo/' + clip]) {
    const p = page(href);
    retryPost(p, { link: post });
    assert.equal(p.run(), null, href);
  }
});

for (const [label, change] of Object.entries({
  'an unrelated message': (_, { card, player, marker }) => {
    marker.innerText = card.innerText = player.innerText = 'Please refresh and try again.';
  },
  'a caption': (_, { marker }) => { marker.selectors.add('[data-e2e="video-desc"]'); },
  'a hidden error': (_, { marker }) => { marker.checkVisibility = () => false; },
  'an occluded error': p => { p.document.elementFromPoint = () => p.document.body; },
  'competing links': (_, { card }) => { anchor(card, '/@other/video/7512345678901234568'); },
  'conflicting item ID': (_, { card }) => { card.attributes['data-item-id'] = '7512345678901234568'; },
  'two visible failed posts': p => { retryPost(p, { x: 770, link: '/@other/video/7512345678901234568' }); },
  'an aborted player': (_, { v }) => { v.error.code = 1; },
  'a protected player': (_, { v }) => { v.mediaKeys = {}; },
  'a media stream': (_, { v }) => { v.srcObject = {}; },
  'a live duration': (_, { v }) => { v.duration = Infinity; },
  'a live player': (_, { player }) => { player.selectors.add('[data-e2e="live-player"]'); },
})) {
  test('retry recovery fails closed for ' + label, () => {
    const p = page(feed);
    const current = retryPost(p, { link: post, hide: true });
    change(p, current);
    assert.equal(p.run(), null);
  });
}

for (const code of [2, 3, 4]) {
  test('recovers the visible TikTok post when playback fails with code ' + code, () => {
    const p = page(feed);
    p.addVideo({ y: -700, link: '/@prev/video/7190000000000000001' });
    const { v, player } = p.addVideo({ link: post + '?tracking=unused' });
    failure(v, code);
    const overlay = new Element(player, ['.error']);
    p.document.elementFromPoint = () => overlay;
    p.addVideo({ y: 780, link: '/@next/video/7190000000000000002' });
    assert.deepEqual(p.run(), failedPost);
  });
}

test('recovers a failed player on a TikTok permalink with no feed link', () => {
  const p = page('https://www.tiktok.com' + post + '?lang=de');
  const { v } = p.addVideo();
  failure(v);
  for (const key of ['currentSrc', 'src']) {
    Object.defineProperty(v, key, { get() { throw Error('private data read'); } });
  }
  assert.deepEqual(p.run(), failedPost);
});

test('allows an exhausted source list, never a placeholder, without reading the stream URL', () => {
  const p = page(feed);
  const { v } = p.addVideo({ link: post });
  failure(v);
  v.error = null;
  v.networkState = 3;
  assert.equal(p.run(), null);
  const source = new Element(v, ['source[src]']);
  source.getAttribute = () => { throw Error('stream URL read'); };
  assert.deepEqual(p.run(), failedPost);
  v.networkState = 2;
  assert.equal(p.run(), null);
});

test('an error on its own cannot identify the current post', () => {
  const bare = page('https://www.tiktok.com' + post);
  assert.equal(bare.run(), null);
  const p = page(feed);
  const { v, card } = p.addVideo();
  failure(v);
  anchor(p.document.body, post);
  assert.equal(p.run(), null);
  anchor(card, post);
  anchor(card, '/@other/video/7512345678901234568');
  assert.equal(p.run(), null);
});

test('rejects stale detail links, live pages, photos and other providers after playback fails', () => {
  for (const href of [
    'https://www.tiktok.com/@other/video/7512345678901234568',
    'https://www.tiktok.com/@video.editor/live',
    'https://www.tiktok.com/live',
    'https://www.tiktok.com/@video.editor/photo/7512345678901234567',
    'https://www.tiktok.com.example.org/foryou',
    watch,
  ]) {
    const p = page(href);
    const { v } = p.addVideo({ link: post, youtube: href === watch });
    failure(v);
    assert.equal(p.run(), null, href);
  }
});

for (const [label, change] of Object.entries({
  'aborted request': (_, v) => { v.error.code = 1; },
  'unknown error': (_, v) => { v.error.code = 999; },
  'no concrete error': (_, v) => { v.error = null; },
  'DRM': (_, v) => { v.mediaKeys = {}; },
  'live stream': (_, v) => { v.duration = Infinity; },
  'live card': (_, v) => { v.parentElement.selectors.add('[data-e2e="live-player"]'); },
  'media stream': (_, v) => { v.srcObject = {}; },
  'hidden player': (_, v) => { v.checkVisibility = () => false; },
  'occluded player': p => { p.document.elementFromPoint = () => p.document.body; },
  'ambiguous failed players': p => {
    failure(p.addVideo({ x: 780, link: '/@other/video/7512345678901234568' }).v);
  },
})) {
  test('a failed TikTok player is still rejected for ' + label, () => {
    const p = page(feed);
    const { v } = p.addVideo({ link: post });
    failure(v);
    change(p, v);
    assert.equal(p.run(), null);
  });
}

test('selects the currently scrolled TikTok, not an earlier or preloaded post', () => {
  const p = page(feed);
  p.addVideo({ y: -640, link: '/@prev/video/7190000000000000001' });
  const { card } = p.addVideo({ link: post + '?lang=de' });
  anchor(card, 'https://www.tiktok.com' + post + '?tracking=unused');
  p.addVideo({ y: 765, link: '/@next/video/7190000000000000002' });
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
});

test('uses the nearest single-player container before outer related links', () => {
  const p = page(feed);
  const { player } = p.addVideo({ link: '/@related/video/7190000000000000002' });
  anchor(player, post);
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
});

test('rejects competing TikTok IDs within the nearest card', () => {
  const p = page(feed);
  const { card } = p.addVideo({ link: post });
  anchor(card, '/@other/video/7512345678901234568');
  assert.equal(p.run(), null);
});

test('never falls back to a neighboring TikTok link or global canonical', () => {
  const p = page(feed);
  p.addVideo();
  p.addVideo({ y: 830, link: post });
  anchor(p.document.body, post);
  assert.equal(p.run(), null);
});

test('rejects a stale TikTok detail route and a different active post', () => {
  const p = page('https://www.tiktok.com' + post);
  p.addVideo({ link: '/@other/video/7512345678901234568' });
  assert.equal(p.run(), null);
});

test('prefers one playing post over a paused neighbor and rejects two active posts', () => {
  const p = page(feed);
  p.addVideo({ x: 5, link: post });
  const other = p.addVideo({ x: 650, link: '/@both/video/7512345678901234568', paused: true });
  assert.deepEqual(p.run(), { author: 'video.editor', id: clip, ...timing });
  other.v.paused = false;
  assert.equal(p.run(), null);
});

for (const [label, href] of Object.entries({
  'non-HTTPS': 'http://www.youtube.com/watch?v=' + id,
  'lookalike hostname': 'https://www.youtube.com.example.org/watch?v=' + id,
  'embedded credentials': 'https://user@youtube.com/watch?v=' + id,
  'unexpected port': 'https://www.youtube.com:8443/watch?v=' + id,
  'YouTube preview': 'https://www.youtube.com/',
  'invalid video ID': 'https://www.youtube.com/watch?v=/bad',
  'conflicting IDs': watch + '&v=OTHERUSER12',
  'embedded player': 'https://www.youtube.com/embed/' + id,
})) {
  test('rejects ' + label, () => {
    const p = page(href);
    p.addVideo({ youtube: true });
    assert.equal(p.run(), null);
  });
}

for (const [label, link] of Object.entries({
  'unrelated host': 'https://example.org' + post,
  'userinfo': 'https://user@tiktok.com' + post,
  'untrusted subdomain': 'https://a.tiktok.com' + post,
  'non-numeric ID': '/@user/video/invalid',
  'noncanonical share link': 'https://vm.tiktok.com/example',
  'unrecognized route': '/@user/photo/7512345678901234567',
})) {
  test('rejects TikTok ' + label, () => {
    const p = page(feed);
    p.addVideo({ link });
    assert.equal(p.run(), null);
  });
}

const invalid = {
  'hidden document': p => { p.document.visibilityState = 'hidden'; },
  'nested frame': p => { p.window.top = {}; },
  'occluded video': p => { p.document.elementFromPoint = () => p.document.body; },
  'detached video': (_, v) => { v.isConnected = false; },
  'hidden player': (_, v) => { v.checkVisibility = () => false; },
  'ended media': (_, v) => { v.ended = true; },
  'pending seek': (_, v) => { v.seeking = true; },
  'missing video data': (_, v) => { v.readyState = 1; },
  'failed player': (_, v) => { v.error = {}; },
  'protected stream': (_, v) => { v.mediaKeys = {}; },
  'media stream': (_, v) => { v.srcObject = {}; },
  'live duration': (_, v) => { v.duration = Infinity; },
  'unknown time': (_, v) => { v.currentTime = NaN; },
  'negative time': (_, v) => { v.currentTime = -1; },
  'past end': (_, v) => { v.currentTime = v.duration + 1; },
  'zero duration': (_, v) => { v.duration = 0; },
  'no video track': (_, v) => { v.videoWidth = 0; },
  'DOM failure': (_, v) => { v.getBoundingClientRect = () => { throw Error('unavailable'); }; },
};

for (const [label, change] of Object.entries(invalid)) {
  test('fails closed for ' + label, () => {
    const p = page();
    const { v } = p.addVideo({ youtube: true });
    change(p, v);
    assert.equal(p.run(), null);
  });
}

test('does not inspect cookies, source URLs, storage or body text', () => {
  const p = page();
  const { v } = p.addVideo({ youtube: true });
  for (const [obj, key] of [[p.document, 'cookie'], [p.document.body, 'textContent'], [p.window, 'localStorage'],
                            [v, 'currentSrc'], [v, 'src']]) {
    Object.defineProperty(obj, key, { get() { throw Error('private data read'); } });
  }
  assert.deepEqual(p.run(), { id, ...timing });
});
