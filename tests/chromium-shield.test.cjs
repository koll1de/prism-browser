'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { installShield } = require('../tools/chromium/app/shield.cjs');

const easy = { file: 'easylist.txt', url: 'https://easylist.to/easylist/easylist.txt' };
const privacy = { file: 'easyprivacy.txt', url: 'https://easylist.to/easylist/easyprivacy.txt' };
const page = 'https://www.tiktok.com/';

function setup(options = {}) {
  const commands = [], events = [];
  let before;
  const shield = installShield({
    session: { webRequest: { onBeforeRequest: fn => { before = fn; } } },
    online: () => true,
    getSource: id => id === 10 ? { tab: 5, url: page } : undefined,
    send(msg) { commands.push(msg); return true; },
    emit(msg) { events.push(msg); },
    fetchList: async () => { throw Error('unit tests must not use the network'); },
    ...options,
  });
  const request = (url, resourceType, webContentsId = 10) => {
    const replies = [];
    before({ url, resourceType, webContentsId, id: 1 }, reply => replies.push(reply.cancel));
    return replies;
  };
  return { ...shield, commands, events, request };
}

test('independent shield checks preserve tab, type and order across redirects', () => {
  const s = setup();
  const first = s.request(page, 'mainFrame');
  const second = s.request('https://cdn.tiktokcdn.com/video.mp4', 'media');
  const third = s.request('wss://worker.tiktok.com/track', 'webSocket');
  assert.deepEqual(s.commands.map(c => [c.cmd, c.id, c.kind, c.source]), [
    ['check', 1, 'document', page], ['check', 2, 'media', page], ['check', 3, 'websocket', page],
  ]);
  assert.deepEqual(first, []);
  s.decision({ id: 3, block: 1 });
  s.decision({ id: 3, block: 0 });
  s.decision({ id: 2, block: null });
  s.decision({ id: 1, block: 2 });
  assert.deepEqual([first, second, third], [[true], [false], [true]]);
  assert.deepEqual(s.events, [
    { evt: 'blocked', tab: 5, page: false, kind: 1 },
    { evt: 'blocked', tab: 5, page: true, kind: 2 },
  ]);
});

test('workers are checked against their site and a closed tab cannot spend a late approval', () => {
  let current = 5;
  const s = setup({getSource:id => id === current ? {tab:id, url:page} : undefined});
  // A service worker has no tab. It still waits for the Rust lists.
  const worker = s.request(page + 'sw.js', 'xhr', -1);
  assert.deepEqual(worker, []);
  assert.deepEqual(s.commands.at(-1).source, page);
  s.decision({id:s.commands.at(-1).id, block:null});
  assert.deepEqual(worker, [false]);
  const blocked = s.request('https://ads.example/x.js', 'script', -1);
  s.decision({id:s.commands.at(-1).id, block:0});
  assert.deepEqual(blocked, [true]);
  // The tab closes while its request is being checked.
  const waiting = s.request(page, 'xhr', 5);
  current = 6;
  s.decision({id:s.commands.at(-1).id, block:null});
  assert.deepEqual(waiting, [true]);
  assert.deepEqual(s.events.filter(e => e.tab !== 0), []);
});

test('first-party telemetry, pings and dedicated tracker hosts are blocked even with empty lists', () => {
  const s = setup();
  for (const url of [
    'https://www.tiktok.com/monitor_browser/collect/batch/',
    'https://mon-va.tiktokv.com/report', 'https://ads.tiktok.com./pixel',
    'https://www.youtube.com/youtubei/v1/log_event?key=abc',
    'https://www.youtube.com/api/%73tats/watchtime?range=300',
    'https://www.instagram.com/api/v1/logging_client_events/',
    'https://www.facebook.com/tr?id=1', 'https://x.com/i/api/1.1/jot/client_event.json',
    'https://analytics.google.com/collect', 'https://www.googletagmanager.com/gtm.js',
    'https://a.doubleclick.net/ads', 'https://bat.bing.com/action/0',
  ]) assert.deepEqual(s.request(url,'xhr'),[true],url);
  assert.deepEqual(s.request(page,'ping'),[true]);
  assert.equal(s.commands.length,0);
  assert.equal(s.events.length,13);
  assert.ok(s.events.every(e => e.kind === 1 && e.tab === 5));
});

test('third-party sites go to the filter lists instead of being cut off', () => {
  const s = setup();
  const urls = ['https://js.datadome.co/tags.js', 'https://geo.captcha-delivery.com/captcha/',
    'https://www.google.com/recaptcha/api.js', 'https://cdnjs.cloudflare.com/lib.js',
    'https://accounts.google.com/gsi/client', 'https://appleid.cdn-apple.com/auth.js'];
  for (const url of urls) {
    const reply = s.request(url, 'script');
    assert.deepEqual(reply, [], url);
    assert.equal(s.commands.at(-1).url, url);
    s.decision({id:s.commands.at(-1).id, block:null});
    assert.deepEqual(reply, [false], url);
  }
  assert.deepEqual(s.events, []);
});

test('switching the extra lists off for a site also lifts the built-in tracker baseline there', () => {
  const s = setup();
  assert.deepEqual(s.request('https://www.googletagmanager.com/gtm.js', 'script'), [true]);
  s.allow('tiktok.com', true);
  const reply = s.request('https://www.googletagmanager.com/gtm.js', 'script');
  assert.deepEqual(reply, []);
  s.decision({id:s.commands.at(-1).id, block:null});
  assert.deepEqual(reply, [false]);
  s.allow('tiktok.com', false);
  assert.deepEqual(s.request('https://www.googletagmanager.com/gtm.js', 'script'), [true]);
});

test('foreground website, player and signed media URLs still pass through the Rust shield', () => {
  for (const [site, links] of [
    [page, ['https://www.tiktok.com/api/recommend/item_list/', 'https://v1.tiktokcdn-eu.com/v.mp4?token=av%2B1']],
    ['https://www.youtube.com/watch?v=clip', ['https://www.youtube.com/youtubei/v1/player',
      'https://i.ytimg.com/vi/clip/hqdefault.jpg', 'https://r3.googlevideo.com/videoplayback?sig=abc%2F123']],
  ]) {
    const s = setup({getSource:() => ({tab:1,url:site})});
    for (const url of links) {
      const result = s.request(url,'xhr');
      assert.equal(s.commands.at(-1)?.url,url);
      s.decision({id:s.commands.at(-1).id,block:null});
      assert.deepEqual(result,[false]);
    }
  }
});

test('failures, pause and shutdown cancel requests without reporting fake blocks', () => {
  const s = setup();
  const replies = s.request(page, 'mainFrame');
  s.decision({ id: 1, block: false });
  assert.deepEqual(replies, [true]);
  const pending = s.request(page, 'script');
  s.setOnline(false);
  s.decision({ id: 2, block: 1 });
  assert.deepEqual(pending, [true]);
  assert.deepEqual(s.request(page, 'xhr'), [true]);
  s.setOnline(true);
  const resumed = s.request(page, 'xhr');
  s.decision({ id: 3, block: null, paused: true });
  assert.deepEqual(resumed, [true]);
  const last = s.request(page, 'media');
  s.close();
  assert.deepEqual(last, [true]);
  assert.deepEqual(s.request(page, 'xhr'), [true]);
  assert.deepEqual(s.events, []);
  for (const send of [() => false, () => { throw Error('pipe closed'); }]) {
    const failed = setup({ send });
    assert.deepEqual(failed.request(page, 'script'), [true]);
    assert.deepEqual(failed.events, []);
  }
});

test('web views deny local files and custom schemes but can render MSE and inline images', () => {
  const s = setup();
  for (const url of ['file:///C:/test', 'prism://settings', 'https://user@a.example/', 'blob:file:///a', 'invalid']) {
    assert.deepEqual(s.request(url, 'subFrame'), [true]);
  }
  assert.deepEqual(s.request('https://a.example/' + 'a'.repeat(140000), 'mainFrame'), [true]);
  assert.deepEqual(s.request('blob:https://www.tiktok.com/id', 'media'), [false]);
  assert.deepEqual(s.request('data:image/png;base64,eg==', 'image'), [false]);
  assert.deepEqual(s.request('data:text/html,test', 'mainFrame'), [true]);
  assert.deepEqual(s.commands, []);
});

test('benchmark allows only its own loopback origin and no list traffic', async () => {
  let fetches = 0;
  const benchmark = 'http://127.0.0.1:53210/prism-benchmark';
  const s = setup({ benchmark, fetchList: () => { fetches++; } });
  await s.lists({ lists: [easy] });
  await s.refreshLists();
  assert.equal(fetches, 0);
  assert.deepEqual(s.request('http://127.0.0.1:53211/v.mp4', 'media'), [true]);
  assert.deepEqual(s.request(page, 'mainFrame'), [true]);
  const replies = s.request(benchmark, 'mainFrame');
  s.decision({ id: 1, block: null });
  assert.deepEqual(replies, [false]);
});

test('only the exact Rust list pairs may refresh, one transfer at a time', async () => {
  const rust = fs.readFileSync(require.resolve('../crates/shield/src/lib.rs'), 'utf8');
  const lists = [...rust.matchAll(/List\s*\{\s*file:\s*"([^"]+)",\s*url:\s*"([^"]+)"/g)]
    .map(([, file, url]) => ({ file, url }));
  assert.ok(lists.length > 0);
  const fetched = [];
  const s = setup({ fetchList: async (url, opts) => {
    fetched.push([url, opts.credentials, opts.redirect]);
    return new Response('list');
  } });
  await s.lists({ lists: [{ file: easy.file, url: page }, { file: '../test', url: easy.url }, null] });
  assert.deepEqual(fetched, []);
  s.lists({ lists });
  s.setOnline(false);
  s.setOnline(true);
  assert.deepEqual(fetched, []);
  await Promise.all([s.refreshLists(), s.refreshLists()]);
  assert.deepEqual(fetched, lists.map(({ url }) => [url, 'omit', 'error']));
  assert.deepEqual(s.commands.map(m => [m.file, m.cmd]), lists.flatMap(({ file }) =>
    ['list_begin', 'list_chunk', 'list_end'].map(cmd => [file, cmd])));
});

test('UTF-8 across transport boundaries stays intact within the Rust byte cap', async () => {
  const text = 'x'.repeat(32764) + '🐈' + 'ß'.repeat(100000);
  const bytes = Buffer.from(text);
  const body = new ReadableStream({ start(c) {
    c.enqueue(bytes.subarray(0, 32766));
    c.enqueue(bytes.subarray(32766));
    c.close();
  } });
  const s = setup({ fetchList: async () => new Response(body, {
    headers: { 'Content-Type': 'text/plain', 'Content-Length': String(bytes.length) },
  }) });
  await s.lists({ lists: [easy] });
  await s.refreshLists();
  const pieces = s.commands.filter(m => m.cmd === 'list_chunk').map(m => m.text);
  assert.ok(pieces.every(p => Buffer.byteLength(p) <= 32768));
  assert.equal(pieces.join(''), text);
  assert.equal(s.commands.at(-1).cmd, 'list_end');
});

test('reject bad filter responses without replacing cached rules', async () => {
  for (const response of [
    new Response('bad', { status: 206 }),
    new Response('bad', { headers: { 'Content-Range': 'bytes 1-3/7' } }),
    new Response('bad', { headers: { 'Content-Type': 'text/html' } }),
    new Response('bad', { headers: { 'Content-Length': '40000000' } }),
    new Response('bad', { headers: { 'Content-Length': '5' } }),
    new Response(''),
    new Response(Uint8Array.of(0xf0), { headers: { 'Content-Type': 'text/plain' } }),
  ]) {
    const s = setup({ fetchList: async () => response });
    await s.lists({ lists: [easy] });
    await s.refreshLists();
    assert.ok(!s.commands.some(m => m.cmd === 'list_end'));
    if (s.commands.length) assert.equal(s.commands.at(-1).cmd, 'list_abort');
  }
});

test('pause aborts list downloads and network resume never restarts them', async () => {
  const attempts = [];
  const s = setup({ fetchList: async (url, { signal }) => {
    attempts.push(url);
    if (attempts.length === 1) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
    return new Response('good');
  } });
  s.setOnline(false);
  await s.lists({ lists: [easy, privacy] });
  assert.deepEqual(attempts, []);
  s.setOnline(true);
  assert.deepEqual(attempts, []);
  const initial = s.refreshLists();
  s.setOnline(false);
  await initial;
  await s.setOnline(true);
  assert.deepEqual(attempts, [easy.url]);
  assert.equal(s.events.at(-1).canceled, true);
  await s.refreshLists();
  assert.deepEqual(attempts, [easy.url, easy.url, privacy.url]);
  assert.equal(s.commands.filter(m => m.cmd === 'list_end').length, 2);
});
