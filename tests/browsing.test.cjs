'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {CHROME_UA, webPermissions, externalLinks} = require('../tools/chromium/app/web.cjs');
const {pageMenuItems} = require('../tools/chromium/app/page-menu.cjs');
const {popupManager} = require('../tools/chromium/app/popups.cjs');
const {createViews} = require('../tools/chromium/app/views.cjs');

test('the user agent reads as plain Chrome on Windows', () => {
  assert.match(CHROME_UA, /^Mozilla\/5\.0 \(Windows NT 10\.0; Win64; x64\) .* Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
  assert.doesNotMatch(CHROME_UA, /Electron|prism/i);
});

function permissions(answer = 1) {
  const handlers = {}, asked = [];
  const session = {
    setPermissionRequestHandler(f) { handlers.request = f; },
    setPermissionCheckHandler(f) { handlers.check = f; },
    setDevicePermissionHandler(f) { handlers.device = f; },
    setDisplayMediaRequestHandler(f) { handlers.display = f; },
  };
  const dialog = {showMessageBox: async (_win, options) => { asked.push(options.message); return {response:answer}; }};
  webPermissions({session, dialog, win:{isDestroyed:() => false}});
  const wc = {getURL:() => 'https://www.youtube.com/watch?v=1'};
  const request = (permission, details = {}) => new Promise(done => handlers.request(wc, permission, done, details));
  return {handlers, asked, request, wc};
}

test('fullscreen and copy buttons work without a question', async () => {
  const p = permissions(0);
  for (const name of ['fullscreen', 'clipboard-sanitized-write', 'pointerLock']) {
    assert.equal(await p.request(name), true, name);
    assert.equal(p.handlers.check(p.wc, name, 'https://www.youtube.com'), true, name);
  }
  assert.deepEqual(p.asked, []);
  assert.equal(p.handlers.device(), false);
});

test('camera, microphone, location and notifications ask once per site', async () => {
  const p = permissions(1);
  const mic = {requestingUrl:'https://discord.com/channels', mediaTypes:['audio']};
  assert.equal(await p.request('media', mic), true);
  assert.equal(await p.request('media', mic), true);
  assert.deepEqual(p.asked, ['discord.com wants your microphone']);
  assert.equal(p.handlers.check(p.wc, 'media', 'https://discord.com'), true);
  assert.equal(p.handlers.check(p.wc, 'media', 'https://other.example'), false);
  const blocked = permissions(0);
  assert.equal(await blocked.request('notifications', {requestingUrl:'https://news.example/'}), false);
  assert.equal(await blocked.request('hid'), false);
  // Cross-site cookie access is refused without a question.
  assert.equal(await blocked.request('storage-access', {requestingUrl:'https://widget.example/'}), false);
  assert.equal(blocked.asked.length, 1);
  assert.equal(await blocked.request('openExternal'), false);
});

test('mailto and app links ask first and Windows tool links are refused', async () => {
  const opened = [], asked = [];
  let answer = 1;
  const external = externalLinks({win:{isDestroyed:() => false}, open:url => opened.push(url),
    dialog:{showMessageBox:async (_w, o) => { asked.push(o.message); return {response:answer}; }}});
  const tab = {url:'https://soundcloud.com/artist'};
  assert.equal(external('https://soundcloud.com/', tab), false);
  assert.equal(external('about:blank', tab), false);
  assert.equal(external('ms-msdt:/id PCWDiagnostic', tab), true);
  assert.equal(external('search-ms:query=x', tab), true);
  assert.equal(external('file:///C:/Windows', tab), true);
  // Unknown schemes are refused too, not just known dangerous ones.
  assert.equal(external('vscode://file/C:/x', tab), true);
  assert.equal(external('some-new-app:run', tab), true);
  assert.deepEqual(asked, []);
  assert.equal(external('mailto:hello@example.com', tab), true);
  await new Promise(setImmediate);
  assert.deepEqual(opened, ['mailto:hello@example.com']);
  assert.match(asked[0], /soundcloud\.com wants to open a mailto: link/);
  answer = 0;
  assert.equal(external('spotify:track:1', tab), true);
  await new Promise(setImmediate);
  assert.deepEqual(opened, ['mailto:hello@example.com']);
});

test('the right-click menu covers links, text fields, selections and the page', () => {
  const calls = [];
  const wc = new Proxy({}, {get:(_, name) => (...args) => calls.push([name, ...args])});
  const base = {wc, canBack:true, canForward:false, openTab:(...a) => calls.push(['tab', ...a]),
    navigate:cmd => calls.push(['nav', cmd]), clipboard:{writeText:t => calls.push(['clip', t])},
    search:q => 'https://duckduckgo.com/?q=' + encodeURIComponent(q)};
  const labels = items => items.filter(i => i.label && i.label !== 'Inspect').map(i => i.label);
  assert.deepEqual(labels(pageMenuItems({...base, params:{linkURL:'https://a.example/x'}})),
    ['Open link in new tab', 'Copy link address']);
  assert.deepEqual(labels(pageMenuItems({...base, params:{linkURL:'javascript:alert(1)'}})),
    ['Back', 'Forward', 'Reload']);
  const field = pageMenuItems({...base, params:{isEditable:true, editFlags:{canPaste:true, canCut:false}}});
  assert.deepEqual(labels(field), ['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select all']);
  field.find(i => i.label === 'Paste').click();
  assert.deepEqual(calls.at(-1), ['paste']);
  assert.equal(field.find(i => i.label === 'Cut').enabled, false);
  const text = pageMenuItems({...base, params:{selectionText:'  lofi beats to study to  '}});
  assert.deepEqual(labels(text), ['Copy', 'Search DuckDuckGo for “lofi beats to study to”']);
  text[1].click();
  assert.deepEqual(calls.at(-1), ['tab', 'https://duckduckgo.com/?q=lofi%20beats%20to%20study%20to', true]);
  const page = pageMenuItems({...base, params:{}});
  assert.equal(page.find(i => i.label === 'Forward').enabled, false);
  page.find(i => i.label === 'Reload').click();
  assert.deepEqual(calls.at(-1), ['nav', 'reload']);
  const image = pageMenuItems({...base, params:{mediaType:'image', srcURL:'https://i.example/a.png', x:3, y:4}});
  assert.deepEqual(labels(image), ['Open image in new tab', 'Save image as…', 'Copy image', 'Copy image address']);
});

function popups() {
  const emitted = [], tab = {tab:1, epoch:0, url:'https://site.example/'};
  class Child extends EventEmitter {
    constructor(o) { super(); this.webContents = o.webContents; }
    isDestroyed() { return !!this.dead; } destroy() { this.dead = true; this.emit('closed'); }
    show() {} focus() {} setTitle() {} setMenu() {} hide() {}
  }
  const m = popupManager({BrowserWindow:Child, win:{}, session:{}, active:() => true,
    emit:e => emitted.push(e), benchmark:null, leaveFull() {}});
  const click = () => m.gesture(tab, {type:'mouseDown', button:'left'});
  return {m, tab, click, emitted};
}

test('target=_blank links open as tabs and sized popups open as windows', () => {
  const p = popups();
  p.click();
  assert.equal(p.m.open(p.tab, {url:'https://a.example/', disposition:'foreground-tab', features:''}).action, 'deny');
  assert.deepEqual(p.emitted.at(-1), {evt:'popup', url:'https://a.example/', foreground:true});
  p.click();
  const popup = p.m.open(p.tab, {url:'https://accounts.google.com/o/oauth2', disposition:'new-window',
    features:'width=500,height=600'});
  assert.equal(popup.action, 'allow');
  p.click();
  assert.equal(p.m.open(p.tab, {url:'https://b.example/', disposition:'background-tab'}).action, 'deny');
  assert.deepEqual(p.emitted.at(-1), {evt:'popup', url:'https://b.example/', foreground:false});
  // Without a click nothing opens.
  assert.equal(p.m.open(p.tab, {url:'https://c.example/', disposition:'foreground-tab'}).action, 'deny');
  assert.equal(p.emitted.length, 2);
});

test('a site’s own fullscreen button fills the window and Escape leaves it', () => {
  const emitted = [];
  const contents = id => Object.assign(new EventEmitter(), {id, isDestroyed:() => false,
    loadURL:() => Promise.resolve(), getURL:() => 'https://www.youtube.com/watch?v=1', getTitle:() => '',
    navigationHistory:{canGoBack:() => false, canGoForward:() => false}, isLoadingMainFrame:() => false,
    focus() {}, setWindowOpenHandler() {}, isAudioMuted:() => false, isCurrentlyAudible:() => false,
    setAudioMuted() {}, setBackgroundThrottling() {}, executeJavaScript() { this.exited = true; return Promise.resolve(); },
    getZoomLevel() { return this.zoom || 0; }, setZoomLevel(z) { this.zoom = z; }});
  const views = [];
  class View { constructor() { this.webContents = contents(views.length + 1); views.push(this); }
    setVisible(v) { this.visible = v; } setBounds(b) { this.box = b; } }
  const win = Object.assign(new EventEmitter(), {webContents:contents(0), isDestroyed:() => false,
    setFullScreen(on) { this.full = on; }, isFullScreen() { return !!this.full; },
    getContentBounds:() => ({width:1200, height:800}), contentView:{addChildView() {}, removeChildView() {}}});
  const m = createViews({win, WebContentsView:View, session:{}, online:() => true, send:() => true,
    emit:e => emitted.push(e), probes:{}});
  m.handle({cmd:'load', tab:1, url:'https://www.youtube.com/watch?v=1'});
  m.handle({cmd:'sync', cur:1, web:[1], modal:false, show:true, rect:{x:10, y:90, w:1100, h:700}});
  const wc = views[0].webContents;
  win.full = true; // Chromium resizes the window first.
  wc.emit('enter-html-full-screen');
  assert.deepEqual(emitted.at(-1), {evt:'fullscreen', on:true});
  assert.deepEqual(views[0].box, {x:0, y:36, width:1200, height:764});
  wc.emit('before-input-event', {preventDefault() {}}, {type:'keyDown', key:'Escape'});
  assert.deepEqual(emitted.at(-1), {evt:'fullscreen', on:false});
  assert.equal(wc.exited, true);
  assert.deepEqual(views[0].box, {x:10, y:90, width:1100, height:700});
  // Ctrl + plus and Ctrl + 0 zoom the page.
  wc.emit('before-input-event', {preventDefault() {}}, {type:'keyDown', key:'=', control:true});
  assert.equal(wc.zoom, 0.5);
  wc.emit('before-input-event', {preventDefault() {}}, {type:'keyDown', key:'0', control:true});
  assert.equal(wc.zoom, 0);
});

test('a popup can open one nested sign-in window and closes with its opener', () => {
  const p = popups();
  const web = id => Object.assign(new EventEmitter(), {id, setWindowOpenHandler(f) { this.open = f; },
    getURL:() => 'https://secure.example/login'});
  p.click();
  const first = p.m.open(p.tab, {url:'https://secure.example/login', disposition:'new-window', features:'width=500'});
  const a = web(11);
  first.createWindow({webContents:a});
  assert.equal(p.m.source(11).tab, 1);
  // No click inside the popup: nothing opens.
  assert.equal(a.open({url:'https://accounts.google.com/', disposition:'new-window', features:'width=500'}).action, 'deny');
  a.emit('before-mouse-event', {}, {type:'mouseDown', button:'left'});
  const second = a.open({url:'https://accounts.google.com/', disposition:'new-window', features:'width=500'});
  assert.equal(second.action, 'allow');
  const b = web(12);
  second.createWindow({webContents:b});
  // A nested window cannot open a third level.
  b.emit('before-mouse-event', {}, {type:'mouseDown', button:'left'});
  assert.equal(b.open({url:'https://third.example/', disposition:'new-window', features:'width=500'}).action, 'deny');
  // Popups only load secure pages.
  let stopped = false;
  b.emit('will-frame-navigate', {url:'http://plain.example/', isMainFrame:true, preventDefault() { stopped = true; }});
  assert.ok(stopped);
  p.m.revoke(p.tab);
  assert.equal(p.m.source(11), undefined);
  assert.equal(p.m.source(12), undefined);
});

test('a click only opens a window from the document it happened in', () => {
  const p = popups();
  const request = {url:'https://accounts.example/', disposition:'new-window', features:'width=500'};
  p.tab.generation = 1;
  p.click();
  p.tab.generation = 2; // The tab navigated to another page after the click.
  assert.equal(p.m.open(p.tab, request).action, 'deny');
  p.click();
  assert.equal(p.m.open(p.tab, request).action, 'allow');
});
