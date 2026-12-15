'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { stripTracking, upgrade, localHost } = require('../tools/chromium/app/links.cjs');
const { installShield } = require('../tools/chromium/app/shield.cjs');
const { forgetSite, siteRoot } = require('../tools/chromium/app/forget.cjs');
const { webPermissions } = require('../tools/chromium/app/web.cjs');
const { command } = require('../tools/chromium/app/policy.cjs');
const { createViews } = require('../tools/chromium/app/views.cjs');

const strip = address => stripTracking(new URL(address));
const secure = address => upgrade(new URL(address));

test('tracking parameters are removed and every other parameter keeps its spelling', () => {
  assert.equal(strip('https://shop.example/p?id=5&utm_source=mail&fbclid=abc&q=a+b%20c#top'),
    'https://shop.example/p?id=5&q=a+b%20c#top');
  assert.equal(strip('https://shop.example/p?gclid=1'), 'https://shop.example/p');
  assert.equal(strip('https://shop.example/p?UTM_Medium=x&flag'), 'https://shop.example/p?flag');
  assert.equal(strip('https://shop.example/p?id=5'), null);
  assert.equal(strip('https://shop.example/p'), null);
  // A broken escape in another parameter is left alone.
  assert.equal(strip('https://shop.example/?%E0%A4%A=1&msclkid=2'), 'https://shop.example/?%E0%A4%A=1');
});

test('share IDs are removed only on the sites that use them for tracking', () => {
  assert.equal(strip('https://www.youtube.com/watch?v=abc&si=XYZ&t=10'), 'https://www.youtube.com/watch?v=abc&t=10');
  assert.equal(strip('https://youtu.be/abc?si=XYZ'), 'https://youtu.be/abc');
  assert.equal(strip('https://x.com/user/status/1?ref_src=twsrc'), 'https://x.com/user/status/1');
  assert.equal(strip('https://units.example/convert?si=metric'), null);
  assert.equal(strip('https://notyoutube.com.example/?si=1'), null);
});

test('public http addresses are upgraded, local ones are left alone', () => {
  assert.equal(secure('http://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(secure('http://example.com:80/'), 'https://example.com/');
  for (const address of ['https://example.com/', 'http://example.com:8080/', 'http://localhost:3000/',
    'http://router/', 'http://192.168.0.1/', 'http://10.0.0.2/', 'http://172.20.1.1/', 'http://127.0.0.1:5000/',
    'http://[::1]/', 'http://printer.local/', 'http://nas.lan/', 'http://app.test/'])
    assert.equal(secure(address), null, address);
  assert.equal(secure('http://172.32.1.1/'), 'https://172.32.1.1/');
  assert.equal(localHost('example.com'), false);
});

function shield(options = {}) {
  let before;
  const commands = [];
  const s = installShield({
    session:{webRequest:{onBeforeRequest:fn => { before = fn; }}}, online:() => true,
    getSource:id => id === 10 ? {tab:5, url:'https://start.example/'} : undefined,
    send(msg) { commands.push(msg); return true; }, emit() {},
    fetchList:async () => { throw Error('unit tests must not use the network'); }, ...options,
  });
  const open = (url, resourceType = 'mainFrame', method = 'GET') => {
    const replies = [];
    before({url, resourceType, method, webContentsId:10, id:1}, reply => replies.push(reply));
    return replies;
  };
  return {...s, open, commands};
}

test('the shield redirects a page to its clean https address before any check', () => {
  const s = shield();
  assert.deepEqual(s.open('http://news.example/story?utm_campaign=x&id=7'),
    [{redirectURL:'https://news.example/story?id=7'}]);
  assert.deepEqual(s.open('https://news.example/story?fbclid=1'), [{redirectURL:'https://news.example/story'}]);
  assert.equal(s.commands.length, 0);
  // The clean address goes through the normal checks.
  assert.deepEqual(s.open('https://news.example/story?id=7'), []);
  assert.equal(s.commands.at(-1).url, 'https://news.example/story?id=7');
  // Images, scripts and form posts are never rewritten.
  assert.deepEqual(s.open('https://cdn.example/pixel.gif?utm_source=x', 'image'), []);
  assert.deepEqual(s.open('https://news.example/login?utm_source=x', 'mainFrame', 'POST'), []);
});

test('a failed https attempt hands back the http address, which loads once allowed', () => {
  const s = shield();
  assert.equal(s.plainAddress(10), null);
  s.open('http://old.example/page');
  assert.equal(s.plainAddress(10), 'http://old.example/page');
  s.allowPlain('http://old.example/page');
  s.settled(10);
  assert.equal(s.plainAddress(10), null);
  // Allowed for this host until Prism closes. Other hosts are still upgraded.
  assert.deepEqual(s.open('http://old.example/page'), []);
  assert.deepEqual(s.open('http://other.example/'), [{redirectURL:'https://other.example/'}]);
});

test('a site with blocking switched off keeps its link parameters', () => {
  const s = shield();
  s.allow('partner.example', true);
  assert.deepEqual(s.open('https://partner.example/?utm_source=x'), []);
  s.allow('partner.example', false);
  assert.deepEqual(s.open('https://partner.example/?utm_source=x'), [{redirectURL:'https://partner.example/'}]);
});

test('forgetting a site removes its cookies and storage and leaves other sites alone', async () => {
  const jar = [
    {name:'sid', domain:'.example.com', path:'/', secure:true},
    {name:'pref', domain:'www.example.com', path:'/app', secure:false},
    {name:'sso', domain:'login.example.com', path:'/', secure:true},
    {name:'other', domain:'.example.org', path:'/', secure:true},
    {name:'near', domain:'notexample.com', path:'/', secure:true},
  ];
  const removed = [], cleared = [];
  const session = {
    cookies:{get:async () => jar, remove:async (url, name) => { removed.push(url + ' ' + name); }},
    clearStorageData:async options => { cleared.push(options.origin); assert.ok(!options.storages.includes('cookies')); },
  };
  assert.equal(siteRoot('www.example.com', jar), 'example.com');
  assert.equal(siteRoot('user.github.io', []), 'user.github.io');
  assert.equal(await forgetSite(session, 'https://www.example.com/account'), 3);
  assert.deepEqual(removed, ['https://example.com/ sid', 'http://www.example.com/app pref', 'https://login.example.com/ sso']);
  assert.deepEqual(cleared.sort(), ['https://example.com', 'https://login.example.com', 'https://www.example.com']);
  assert.equal(await forgetSite(session, 'file:///C:/a.html'), 0);
});

test('site permissions can be listed and reset', async () => {
  let request, check;
  const session = {setPermissionRequestHandler:fn => { request = fn; }, setPermissionCheckHandler:fn => { check = fn; },
    setDevicePermissionHandler() {}, setDisplayMediaRequestHandler() {}};
  let asked = 0;
  const dialog = {showMessageBox:async () => { asked++; return {response:1}; }};
  const permissions = webPermissions({session, dialog, win:{isDestroyed:() => false}});
  const ask = (permission, url, details = {}) => new Promise(done =>
    request({getURL:() => url}, permission, done, {requestingUrl:url, ...details}));
  assert.equal(await ask('media', 'https://meet.example/room', {mediaTypes:['audio']}), true);
  assert.equal(await ask('geolocation', 'https://meet.example/room'), true);
  assert.deepEqual(permissions.list('https://meet.example/other'),
    [{name:'Camera or microphone', allowed:true}, {name:'Location', allowed:true}]);
  assert.deepEqual(permissions.list('https://elsewhere.example/'), []);
  assert.equal(check(null, 'geolocation', 'https://meet.example'), true);
  permissions.reset('https://meet.example/room');
  assert.deepEqual(permissions.list('https://meet.example/'), []);
  assert.equal(check(null, 'geolocation', 'https://meet.example'), false);
  // The site has to ask again.
  await ask('geolocation', 'https://meet.example/room');
  assert.equal(asked, 3);
});

test('find and site commands are accepted only in their exact shape', () => {
  assert.deepEqual(command({cmd:'find', tab:3, text:'prism', next:true, forward:false}),
    {cmd:'find', tab:3, text:'prism', forward:false, next:true});
  assert.deepEqual(command({cmd:'find', tab:3, text:'prism'}), {cmd:'find', tab:3, text:'prism', forward:true, next:false});
  assert.equal(command({cmd:'find', tab:3, text:''}), null);
  assert.equal(command({cmd:'find', tab:3, text:'x'.repeat(257)}), null);
  assert.equal(command({cmd:'find', text:'prism'}), null);
  assert.deepEqual(command({cmd:'find_stop', tab:3, keep:true, extra:1}), {cmd:'find_stop', tab:3, keep:true});
  for (const cmd of ['forget', 'site_info', 'reset_permissions'])
    assert.deepEqual(command({cmd, tab:3, url:'https://x.example/'}), {cmd, tab:3});
});

test('Ctrl+F searches the open page and reports the match count', async () => {
  const found = [], events = [], loads = [];
  const wc = Object.assign(new EventEmitter(), {id:1, isDestroyed:() => false,
    loadURL:url => { loads.push(url); return Promise.resolve(); }, getURL:() => 'https://docs.example/', getTitle:() => '',
    navigationHistory:{canGoBack:() => false, canGoForward:() => false}, isLoadingMainFrame:() => false,
    focus() {}, setWindowOpenHandler() {}, isAudioMuted:() => false, isCurrentlyAudible:() => false,
    setAudioMuted() {}, setBackgroundThrottling() {},
    findInPage(text, options) { found.push([text, options]); }, stopFindInPage(action) { found.push(action); }});
  class View { constructor() { this.webContents = wc; } setVisible() {} setBounds() {} }
  const shell = Object.assign(new EventEmitter(), {focus() {}});
  const win = Object.assign(new EventEmitter(), {webContents:shell, isDestroyed:() => false,
    isFullScreen:() => false, getContentBounds:() => ({width:1200, height:800}),
    contentView:{addChildView() {}, removeChildView() {}}});
  const plain = [];
  const m = createViews({win, WebContentsView:View, session:{}, online:() => true, send:() => true,
    emit:msg => events.push(msg), probes:{},
    insecure:{start:id => plain.push('start ' + id), failed:async () => 'http://old.example/'}});
  m.handle({cmd:'load', tab:1, url:'https://docs.example/'});
  m.handle({cmd:'sync', cur:1, web:[1], modal:false, show:true, rect:{x:10, y:90, w:1100, h:700}});
  wc.emit('before-input-event', {preventDefault() {}}, {type:'keyDown', key:'f', control:true});
  assert.deepEqual(events.filter(e => e.evt === 'shortcut'), [{evt:'shortcut', action:'find'}]);
  m.handle({cmd:'find', tab:1, text:'prism', forward:true, next:false});
  m.handle({cmd:'find', tab:1, text:'prism', forward:false, next:true});
  wc.emit('found-in-page', {}, {finalUpdate:false, activeMatchOrdinal:1, matches:2});
  wc.emit('found-in-page', {}, {finalUpdate:true, activeMatchOrdinal:2, matches:7});
  m.handle({cmd:'find_stop', tab:1, keep:false});
  assert.deepEqual(found, [['prism', {forward:true, findNext:false}], ['prism', {forward:false, findNext:true}],
    'clearSelection']);
  assert.deepEqual(events.filter(e => e.evt === 'found'), [{evt:'found', tab:1, at:2, of:7}]);
  assert.equal(m.page(1).url, 'https://docs.example/');
  assert.equal(m.page(2), null);
  // A failed https attempt loads the http page only after the hook agrees.
  wc.emit('did-start-navigation', {isMainFrame:true, isSameDocument:false, url:'https://old.example/'});
  assert.deepEqual(plain, ['start 1']);
  wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://old.example/', true);
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://old.example/img', false);
  await new Promise(setImmediate);
  assert.equal(loads.includes('http://old.example/'), false);
  wc.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'https://old.example/', true);
  await new Promise(setImmediate);
  assert.equal(loads.at(-1), 'http://old.example/');
});

test('private tabs get their own in-memory session, and links from them stay private', () => {
  const made = [], events = [];
  const fake = name => ({name, webRequest:{onBeforeRequest() {}}});
  const normal = fake('persist:prism-web'), secret = fake('prism-private');
  const contents = session => Object.assign(new EventEmitter(), {id:made.length + 1, session,
    isDestroyed:() => false, loadURL:() => Promise.resolve(), getURL:() => 'https://mail.example/',
    getTitle:() => '', navigationHistory:{canGoBack:() => false, canGoForward:() => false},
    isLoadingMainFrame:() => false, focus() {}, setWindowOpenHandler() {}, isAudioMuted:() => false,
    isCurrentlyAudible:() => false, setAudioMuted() {}, setBackgroundThrottling() {}});
  class View {
    constructor({webPreferences}) { this.webContents = contents(webPreferences.session); made.push(this.webContents); }
    setVisible() {} setBounds() {}
  }
  const shell = Object.assign(new EventEmitter(), {focus() {}});
  const win = Object.assign(new EventEmitter(), {webContents:shell, isDestroyed:() => false,
    isFullScreen:() => false, getContentBounds:() => ({width:1200, height:800}),
    contentView:{addChildView() {}, removeChildView() {}}});
  const m = createViews({win, WebContentsView:View, session:normal, privateSession:secret, online:() => true,
    send:() => true, emit:msg => events.push(msg), probes:{}});
  m.handle({cmd:'load', tab:1, url:'https://mail.example/', private:true});
  m.handle({cmd:'load', tab:2, url:'https://news.example/'});
  assert.deepEqual(made.map(wc => wc.session.name), ['prism-private', 'persist:prism-web']);
  m.handle({cmd:'sync', cur:1, web:[1, 2], modal:false, show:true, rect:{x:0, y:0, w:800, h:600}});
  m.handle({cmd:'sync', cur:2, web:[1, 2], modal:false, show:true, rect:{x:0, y:0, w:800, h:600}});
  assert.equal(m.page(1).private, true);
  assert.equal(m.page(2).private, false);
  // The same tab cannot switch sessions on a later load.
  m.handle({cmd:'load', tab:1, url:'https://mail.example/x'});
  assert.equal(made.length, 2);
  // Ctrl+Shift+N asks the interface for a private tab.
  m.handle({cmd:'sync', cur:1, web:[1, 2], modal:false, show:true, rect:{x:0, y:0, w:800, h:600}});
  made[0].emit('before-input-event', {preventDefault() {}}, {type:'keyDown', key:'N', control:true, shift:true});
  assert.deepEqual(events.filter(e => e.evt === 'shortcut').at(-1), {evt:'shortcut', action:'private_tab'});
});

test('the private command shapes and the session clean-up', async () => {
  assert.deepEqual(command({cmd:'load', tab:2, url:'https://a.example/', private:true}),
    {cmd:'load', tab:2, url:'https://a.example/', private:true});
  assert.deepEqual(command({cmd:'load', tab:2, url:'https://a.example/', private:'yes'}),
    {cmd:'load', tab:2, url:'https://a.example/'});
  assert.deepEqual(command({cmd:'private_end', tab:9}), {cmd:'private_end'});
  // The same shield checks run on the private session.
  const hooked = [];
  installShield({session:{webRequest:{onBeforeRequest:fn => hooked.push(['web', fn])}},
    extraSessions:[{webRequest:{onBeforeRequest:fn => hooked.push(['private', fn])}}],
    online:() => true, getSource:() => undefined, send:() => true, emit() {},
    fetchList:async () => { throw Error('no network'); }});
  assert.deepEqual(hooked.map(([name]) => name), ['web', 'private']);
  assert.equal(hooked[0][1], hooked[1][1]);
});
