'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { installPrivacyHeaders } = require('../tools/chromium/app/privacy-headers.cjs');

function setup(cookies) {
  let before, received;
  const ready = installPrivacyHeaders({ cookies, webRequest: {
    onBeforeSendHeaders(fn) { before = fn; },
    onHeadersReceived(fn) { received = fn; },
  } });
  function run(fn, details) {
    const replies = [];
    fn(details, result => replies.push(result));
    assert.equal(replies.length, 1);
    return replies[0];
  }
  return {
    ready,
    send: requestHeaders => run(before, { requestHeaders }).requestHeaders,
    receive: responseHeaders => run(received, { responseHeaders }).responseHeaders,
  };
}

test('outgoing cookies use exact names and keep login, range and origin headers', () => {
  const { send } = setup();
  const keep = 'session=ab==; _gateway=x; _GA=y; _ga_session=z; __utm_preferences=1; other=_fbp=a';
  const media = { Authorization: 'Bearer test', Range: 'bytes=100-199', Origin: 'https://site.test' };
  const request = Object.freeze({
    ...media, 'sec-gpc': '0', 'Sec-Gpc': '0',
    cOoKiE: '_ga=a; _ga_F12AB345CD=b; _gat_gtag_UA_123_1=c; ' + keep + '; _ttp=d; __utmz=e',
  });
  assert.deepEqual(send(request), { ...media, cOoKiE: keep, 'Sec-GPC': '1' });
  assert.deepEqual(send({ Cookie: '_gid=x;_fbp=y; __utma=z' }), { 'Sec-GPC': '1' });
  assert.deepEqual(send({ Cookie: '_gid=1; _fbp=2; ' }), { 'Sec-GPC': '1' });
  assert.deepEqual(send({ Cookie: 'a=1;b=2' }), { Cookie: 'a=1;b=2', 'Sec-GPC': '1' });
  assert.deepEqual(send({}), { 'Sec-GPC': '1' });
});

test('response filters keep complete auth cookies and playback headers, including dates', () => {
  const { receive } = setup();
  const login = 'session=abc==; Expires=Wed, 21 Oct 2037 07:28:00 GMT; Secure; HttpOnly';
  const path = '_gateway=test; Path=/_ga; SameSite=Lax';
  const media = {
    'Content-Range': ['bytes 100-199/1000'], 'Content-Type': ['video/mp4'],
    'Access-Control-Allow-Origin': ['https://site.test'], 'Content-Security-Policy': ["default-src 'self'"],
  };
  const response = Object.freeze({
    ...media, nEl: ['{}'], 'Report-To': ['{}'], 'reporting-ENDPOINTS': ['example'],
    'SPECULATION-rules': ['/rules'], 'x-dns-prefetch-control': ['on'],
    'sEt-Cookie': Object.freeze(['_fbp=1; Path=/', login, '_ga_F12AB345CD=2', path, '__utmb=3']),
  });
  const off = { 'X-DNS-Prefetch-Control': ['off'] };
  assert.deepEqual(receive(response), { ...media, ...off, 'sEt-Cookie': [login, path] });
  assert.deepEqual(receive({ 'Set-Cookie': ['_ttp=1', '_gid=2'] }), off);
  assert.equal(receive(undefined), undefined);
});

test('analytics cookies set by site script are also retired without looping on deletion', async () => {
  let changed;
  const removed = [];
  const {ready} = setup({
    on(name, fn) { assert.equal(name, 'changed'); changed = fn; },
    get: async () => [],
    remove: async (scope,name) => removed.push([scope,name]),
  });
  await ready;
  const c = {name:'_ttp',domain:'shop.example',path:'/'};
  changed(null,c,'explicit',false);
  changed(null,c,'explicit',true);
  changed(null,{...c,name:'login'},'explicit',false);
  assert.deepEqual(removed, [['https://shop.example/','_ttp']]);
});

test('startup cleanup scopes local removals to recognized names and keeps going after errors', async () => {
  const removed = [];
  const { ready, send } = setup({
    async get() {
      return [
        { name: 'session', domain: '.site.test', path: '/' },
        { name: '_ga', domain: '.site.test', path: '/shop' },
        { name: '_ga_session', domain: 'other.test', path: '/' },
        { name: '_ga_AB123DE456', domain: 'other.test', path: '/' },
        { name: '_ttp', domain: 'video.test' },
      ];
    },
    async remove(url, name) {
      removed.push([url, name]);
      if (name === '_ga') throw Error('locked');
    },
  });
  assert.equal(send({ Cookie: '_ga=1; auth=2' }).Cookie, 'auth=2');
  await ready;
  assert.deepEqual(removed, [
    ['https://site.test/shop', '_ga'], ['https://other.test/', '_ga_AB123DE456'],
    ['https://video.test/', '_ttp'],
  ]);
  const unavailable = setup({ async get() { throw Error('unavailable'); } });
  await unavailable.ready;
  assert.deepEqual(unavailable.send({ Cookie: '_fbp=1' }), { 'Sec-GPC': '1' });
});
