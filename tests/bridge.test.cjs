// Exercise the real bridge with an in-memory shell and native message queue.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

// Exercise the real shield text and site switch alongside the native events.
const shell = fs.readFileSync(require.resolve('../ui/prism.html'), 'utf8');
function section(start, end) {
  const i = shell.indexOf(start), j = shell.indexOf(end, i);
  assert.ok(i >= 0 && j > i);
  return shell.slice(i, j);
}
const protectionUI = new vm.Script([
  section('function hostOf(t)', 'let toastTimer;'),
  section('function blockedRequests(', "$('#shSw').onclick"),
].join('\n'), { filename: 'prism.html' });

function harness(settings = {}, chromium = false) {
  const commands = [], frames = [], nodes = new Map(), rows = [];
  let now = 0, tick = null, seq = 0;
  function $(selector) {
    if (!nodes.has(selector)) {
      nodes.set(selector, {
        hidden: true, open: false, dataset: {}, attributes: {},
        style: { setProperty() {}, removeProperty() {} },
        toggleAttribute(k, v) { this[k] = v },
        classList: { add() {}, contains(){return false;} }, setAttribute(k, v) { this.attributes[k] = v },
        append() {}, addEventListener(type, fn) { this['on' + type] = fn }, removeAttribute(k) { delete this.attributes[k] },
        insertAdjacentHTML() {}, closest() { return this }, focus() {}, select() {}, blur() {},
        getBoundingClientRect: () => ({ top: 80, left: 0, right: 1200, width: 1200, height: 600 }),
      });
    }
    return nodes.get(selector);
  }
  const makeTab = (s = 'newtab', q = '') => ({ id: ++seq, s, q });
  class Observer { observe() {} }
  const host = {
    $, $$: s => s === '#dlList .download' ? rows : [], URL, URLSearchParams,
    location: { search: '?native=1' }, performance: { now: () => now },
    console: { log: data => commands.push(JSON.parse(data.split('prism:')[1])) },
    innerWidth: 1200, setTimeout() {}, clearTimeout() {},
    document: {
      documentElement: $('html'), body: $('body'), head: $('head'),
      createElement: t => $(t), getElementById: s => $('#' + s),
    },
    ResizeObserver: Observer, MutationObserver: Observer, addEventListener() {},
    requestAnimationFrame: f => frames.push(f), clearInterval: () => { tick = null },
    setInterval: f => { tick = f; return 1 },
    current: () => host.tabs.find(t => t.id === host.cur),
    tabs: [makeTab()], cur: 1, makeTab, pending: new Map(), activePop: null,
    getLocal: (k, fallback) => settings[k] ?? fallback,
    saveLocal: (k, v) => { settings[k] = v },
    localStorage: { removeItem: k => { delete settings[k.slice('prism.v1.'.length)] } },
    downloads: [], vpn: true, sites: { web: {} }, disabledHosts: new Set(), prefs:{scrollbar:'prism'},
    icon: s => s, paths: {}, displayURL: url => url.href, content() {}, info() { return { b: [0, 0, 0] } },
    draw() { host.drawTabs(); host.drawNav() }, drawNav() { host.drawProtection() }, drawTabs() {},
    drawDownloads() {
      rows.length = 0;
      for (const _ of host.downloads) {
        const row = { small: {}, append(button) { this.button = button }, button: { remove() { row.removed = true } },
          querySelector: s => row[s] };
        rows.push(row);
      }
    },
    setVpn(enabled) {
      host.vpn = enabled;
      $('#lock').hidden = enabled;
      if (!enabled) host.tabs.forEach(host.stop);
      host.draw();
    },
    glassTick() {}, resumeGlass() {}, movingAllowed(){return true;}, snapshot() {}, load() {}, toast() {},
    togglePanel(id) { host.activePop = $('#' + id); host.activePop.hidden = false },
    closePops() { if (host.activePop) host.activePop.hidden = true; host.activePop = null }, move() {}, remember() {},
    stop(t) { host.pending.delete(t.id) },
  };
  host.window = host;
  if (chromium) host.prismHost = {
    send: msg => commands.push(JSON.parse(JSON.stringify(msg))),
    listen() {},
  };
  vm.createContext(host);
  host.closed = [];
  vm.runInContext(section('function closeTab(id)', 'const wide='), host);
  protectionUI.runInContext(host);
  for (const file of ['memory.js', 'dock.js', 'media.js', 'bridge.js']) {
    vm.runInContext(fs.readFileSync(require.resolve('../ui/' + file), 'utf8'), host, { filename: file });
  }
  function flush() {
    for (const f of frames.splice(0)) f();
  }
  flush();
  return {
    $, commands, rows, host, flush, tick: value => { now = value; tick?.(); flush() },
    send(msg) { host.__prism.on(msg); flush() },
    last: cmd => commands.findLast(c => c.cmd === cmd),
    select(id) { host.cur = id; host.draw(); flush() },
  };
}

test('the website scrollbar preference updates the native view and persists',()=>{
  const settings={}, h=harness(settings,true);
  assert.equal(h.$('#scrollbarRow').hidden,false);
  h.$('#scrollbar').onchange({target:{value:'slim'}}); h.flush();
  assert.equal(settings.settings.scrollbar,'slim');
  assert.equal(h.last('sync').scrollbar,'slim');
});

test('the page fullscreen control follows real web tabs and native mode changes', () => {
  const h = harness({},true);
  const b = h.$('#pageFull');
  assert.equal(b.hidden,true);
  b.onclick();
  assert.equal(h.last('window'),undefined);
  h.send({evt:'popup',url:'https://example.org/'});
  assert.equal(b.hidden,false);
  assert.match(b.dataset.tip,/F11/);
  b.onclick();
  assert.deepEqual(h.last('window'),{cmd:'window',action:'fullscreen'});
  h.host.togglePanel('customP');
  h.send({evt:'fullscreen',on:true});
  assert.equal(h.host.activePop, null);
  assert.match(b.dataset.tip,/Esc/);
  assert.equal(h.$('#fullBar').hidden,false);
  const count = h.commands.length;
  h.$('#exitFull').onclick();
  assert.deepEqual(h.commands.slice(count),[{cmd:'window',action:'fullscreen'}]);
  h.send({evt:'fullscreen',on:false});
  assert.equal(h.$('#fullBar').hidden,true);
  const after = h.commands.length;
  h.$('#exitFull').onclick();
  assert.equal(h.commands.length,after);
  h.select(1);
  assert.equal(b.hidden,true);
});

test('the music download button follows the active SoundCloud tab only',()=>{
  const h=harness({},true), url='https://soundcloud.com/you/likes';
  const button=h.$('#saveTrack');
  assert.ok(button.hidden);
  h.send({evt:'popup',url});
  const tab=h.last('load').tab;
  const update=url=>h.send({evt:'state',url,tab,loading:false,title:'fixture'});
  update(url);
  assert.equal(button.hidden,false);
  button.onclick();
  assert.deepEqual(h.last('soundcloud_download'),{cmd:'soundcloud_download',tab});
  for (const address of ['https://soundcloud.com.example.org/','https://secure.soundcloud.com/','https://elsewhere.test/']) {
    update(address);
    assert.ok(button.hidden);
    button.onclick();
  }
  update('https://www.soundcloud.com/band/song');
  assert.equal(button.hidden,false);
  h.select(1);
  assert.ok(button.hidden);
  button.onclick();
  assert.equal(h.commands.filter(e=>e.cmd==='soundcloud_download').length,1);
});

test('a failed SoundCloud handoff displays the existing retry control without granting it',()=>{
  const h=harness({},true), url='https://soundcloud.com/';
  h.send({evt:'popup',url});
  const tab=h.last('load').tab;
  const update=url=>h.send({evt:'state',url,tab,loading:false,title:'fixture'});
  const offer=()=>h.send({evt:'soundCloudRetry',tab});
  update('https://soundcloud.com.evil.test/');
  offer();
  assert.ok(!h.host.activePop);
  update(url);
  h.select(1);offer();
  assert.ok(!h.host.activePop);
  h.select(h.host.tabs.at(-1).id);
  h.host.togglePanel('menuP');
  offer();
  assert.equal(h.host.activePop,h.$('#menuP'));
  h.host.closePops();offer();
  assert.equal(h.host.activePop,h.$('#shieldP'));
  assert.equal(h.$('#soundCloudChecks').hidden,false);
  assert.equal(h.$('#checkReason').hidden,false);
  assert.equal(h.last('soundcloud_checks'),undefined);
  h.$('#retrySoundCloud').onclick();
  assert.deepEqual(h.last('soundcloud_checks'),{cmd:'soundcloud_checks',tab});
  assert.ok(!h.host.activePop);
  h.send({evt:'nav',tab});
  assert.equal(h.$('#checkReason').hidden,true);
  update('https://elsewhere.test/');
  assert.equal(h.$('#soundCloudChecks').hidden,true);
  h.$('#retrySoundCloud').onclick();
  assert.equal(h.commands.filter(e=>e.cmd==='soundcloud_checks').length,1);
});

test('local scans never trigger signature updates without a click', () => {
  const h = harness({},true);
  h.send({evt:'scanner',verified:true,time:Date.now()});
  assert.equal(h.$('#scanStatus').textContent,'');
  assert.equal(h.$('#scanStatus').hidden,true);
  const button = h.$('#updateAV');
  h.$('#pauseBrowsing').onclick(); h.flush();
  button.onclick();
  h.$('#pauseBrowsing').onclick(); h.flush();
  assert.equal(h.last('refresh_av'),undefined);
  button.onclick();
  button.onclick();
  h.send({evt:'scanner',verified:true,time:0,result:'failed'});
  assert.match(h.$('#scanStatus').textContent,/Update interrupted/);
  assert.equal(button.disabled,false);
  h.send({evt:'scanner',verified:false,time:0});
  assert.equal(button.disabled,true);
  button.onclick();
  assert.deepEqual(h.commands.filter(m => m.cmd === 'refresh_av'), [{cmd:'refresh_av'}]);
});

test('Chromium exposes manual updates without refreshing on startup or after pause', () => {
  const h = harness({},true);
  h.send({evt:'net',systemDns:true});
  assert.equal(h.$('#dnsV').textContent,'Windows DNS');
  h.send({evt:'filters',loaded:0,fresh:0,total:7,rules:0});
  assert.equal(h.last('refresh_lists'), undefined);
  const button = h.$('#updateLists');
  h.$('#pauseBrowsing').onclick(); h.flush();
  button.onclick();
  h.$('#pauseBrowsing').onclick(); h.flush();
  assert.equal(h.last('refresh_lists'), undefined);
  button.onclick();
  button.onclick();
  assert.deepEqual(h.commands.filter(m => m.cmd === 'refresh_lists'), [{cmd:'refresh_lists'}]);
  assert.equal(button.disabled,true);
  h.send({evt:'listRefresh',received:7,total:7,canceled:false});
  assert.equal(button.disabled,false);
});

test('open a web tab, dock and close menu while retaining the visible native view', () => {
  const h = harness();
  h.send({ evt: 'popup', url: 'https://example.org/' });
  const first = h.last('sync');
  assert.equal(first.show, true);
  assert.equal(first.cur, h.last('load').tab);
  h.host.activePop = h.$('#menuP');
  h.host.activePop.hidden = false;
  h.host.draw(); h.flush();
  assert.equal(h.last('sync').show, true);
  assert.ok(h.last('sync').rect.w < first.rect.w);
  h.host.closePops(); h.flush();
  assert.deepEqual(h.last('sync'), first);
  h.$('#edit').open = true;
  h.host.draw(); h.flush();
  assert.equal(h.last('sync').modal, true);
  assert.equal(h.last('sync').show, true);
});

test('a page closing its own view closes only its tab and cannot reload it', () => {
  const h = harness();
  h.send({ evt: 'popup', url: 'https://first.test/' });
  const first = h.last('load').tab;
  h.send({ evt: 'popup', url: 'https://second.test/' });
  const second = h.last('load').tab;
  h.send({ evt: 'tabClosed', tab: first });
  assert.equal(h.last('sync').cur, second);
  assert.deepEqual(h.last('sync').web, [second]);
  h.send({ evt: 'tabClosed', tab: second });
  assert.equal(h.host.current().s, 'newtab');
  assert.deepEqual(h.last('sync').web, []);
  h.send({ evt: 'missing', tab: second });
  assert.equal(h.commands.filter(m => m.cmd === 'load').length, 2);
  assert.equal(h.last('stop'), undefined);
  h.host.restoreTab(); h.flush();
  const next = h.last('sync').cur;
  assert.notEqual(next, second);
  h.send({ evt: 'tabClosed', tab: second });
  h.send({ evt: 'missing', tab: next });
  assert.equal(h.last('load').tab, next);
  assert.equal(h.host.current().q, 'https://second.test/');
});

test('defer background and restored tabs, resume on demand with new IDs', () => {
  const settings = { restoreTabs: true, openTabs: ['https://first.test/', 'file://local'] };
  const h = harness(settings);
  h.send({ evt: 'popup', url: 'https://second.test/', foreground: false });
  assert.equal(h.host.tabs.length, 3);
  assert.equal(h.last('load'), undefined);
  assert.deepEqual(h.last('sync').web, []);
  h.select(2);
  const old = h.last('sync').cur;
  h.send({ evt: 'missing', tab: old });
  h.send({ evt: 'missing', tab: old });
  assert.equal(h.commands.filter(m => m.cmd === 'load').length, 1);
  assert.equal(h.last('load').url, 'https://first.test/');
  h.send({ evt: 'net', doh: true });
  assert.equal(h.commands.filter(m => m.cmd === 'vpn').length, 1);
  assert.equal(h.$('#networkState').textContent, 'Online');
  assert.equal(h.$('#dnsV').textContent, 'DoH configured');
  h.$('#pauseBrowsing').onclick(); h.flush();
  assert.deepEqual(h.last('sync').web, []);
  assert.equal(h.last('sync').show, false);
  h.$('#reconnect').onclick(); h.flush();
  assert.notEqual(h.last('sync').cur, old);
  h.send({ evt: 'state', tab: old, url: 'https://stale.test/' });
  assert.equal(h.host.current().q, 'https://first.test/');
  h.$('#restoreTabs').onclick();
  assert.equal(settings.openTabs, undefined);
});

test('native approval unloads a background tab and keeps its URL for reload', () => {
  const h = harness({ memoryMode: 'gaming' });
  h.send({ evt: 'popup', url: 'https://example.org/' });
  const { tab, url } = h.last('load');
  h.send({ evt: 'state', tab, url, title: 'Test', loading: false });
  h.select(1);
  h.tick(119999);
  assert.equal(h.last('probe_idle'), undefined);
  h.tick(120000);
  const probe = h.last('probe_idle');
  assert.equal(probe.tab, tab);
  h.send({ evt: 'sleepSafe', tab, attempt: probe.id, safe: true });
  assert.deepEqual(h.last('sync').web, []);
  h.send({ evt: 'tabClosed', tab });
  assert.equal(h.host.tabs.length, 2);
  h.select(2);
  const next = h.last('sync').cur;
  assert.notEqual(next, tab);
  h.send({ evt: 'missing', tab: next });
  assert.equal(h.last('load').url, url);
  assert.equal(h.last('load').tab, next);
});

test('unscanned files are distinct from clean downloads and have no open button', () => {
  const h = harness();
  h.send({ evt: 'download', id: 5, name: 'file.txt', state: 'unscanned' });
  assert.match(h.rows[0].small.textContent, /^Unscanned/);
  assert.equal(h.rows[0].removed, true);
});

function mediaPage(site, chromium = false) {
  const h = harness({}, chromium);
  const url = site === 'youtube' ? 'https://www.youtube.com/watch?v=Ab_-1234567' : 'https://www.tiktok.com/foryou';
  h.send({ evt: 'popup', url });
  const tab = h.last('load').tab;
  h.send({ evt: 'state', tab, url, title: 'Video', loading: false });
  h.reply = (extra = {}) => h.send({ evt:'media', tab, site, duration:14400, position:5400,
    attempt:h.last('probe_media').id, ...extra });
  return h;
}

test('four-hour YouTube video opens the editor with a precise one-minute selection', () => {
  const h = mediaPage('youtube'), $ = h.$;
  assert.equal($('#saveVideo').hidden, false);
  assert.equal($('#snapChoice').hidden, true);
  $('#saveVideo').onclick();
  h.reply();
  assert.equal(h.last('save_video'), undefined);
  assert.equal(h.last('sync').show, true);
  assert.equal($('#clipP').hidden, false);
  assert.equal($('#clipFrom').value, '01:30:00');
  assert.equal($('#clipTo').value, '01:31:00');
  assert.equal($('#clipLength').textContent, '00:01:00');
  $('#saveClip').onclick();
  assert.deepEqual(h.last('save_video'), { cmd:'save_video', tab:h.last('load').tab, id:1, start:5400, end:5460 });
  assert.equal(h.host.activePop, null);
});

test('ranges, typed times and bounds update one selection', () => {
  const h = mediaPage('youtube'), $ = h.$;
  $('#saveVideo').onclick(); h.reply();
  for (const invalid of ['01:30:00', '01:90:10', '-10', '04:00:01', '12:00:00:00', '', 'NaN']) {
    $('#clipTo').value = invalid;
    $('#clipTo').oninput();
    assert.equal($('#saveClip').disabled, true, invalid);
    $('#saveClip').onclick();
    assert.equal(h.last('save_video'), undefined);
  }
  $('#clipTo').value = '01:32:10';
  $('#clipTo').oninput();
  assert.equal($('#saveClip').disabled, false);
  assert.equal($('#clipLength').textContent, '00:02:10');
  $('#rangeFrom').value = '5520'; $('#rangeFrom').oninput();
  assert.equal($('#clipLength').textContent, '00:00:10');
  $('#rangeTo').value = '5500'; $('#rangeTo').oninput();
  assert.equal($('#clipLength').textContent, '00:00:01');
  $('#clipAll').onclick();
  assert.equal($('#clipLength').textContent, '04:00:00');
});

test('TikTok uses a single direct action without copying or opening another site', () => {
  const h = mediaPage('tiktok');
  assert.equal(h.$('#snapChoice').hidden, false);
  h.$('#saveVideo').onclick(); h.reply();
  assert.deepEqual(h.last('save_video'), { cmd:'save_video', tab:h.last('load').tab, id:1 });
  assert.equal(h.host.tabs.length, 2);
  assert.equal(h.host.activePop, null);
});

function previewPage(chromium = false) {
  const h = mediaPage('tiktok', chromium), video = h.$('#tikTokVideo');
  Object.assign(video, {
    play() { this.played = true; return Promise.resolve() },
    pause() { this.played = false },
    load() { this.reset = true },
  });
  assert.equal(h.$('#playTikTok').hidden, false);
  h.$('#playTikTok').onclick();
  h.reply({ playbackError:true, duration:0, position:0, link:'https://www.tiktok.com/@demo/video/7545678912345678901' });
  const tab = h.last('load').tab;
  assert.deepEqual(h.last('play_tiktok'), { cmd:'play_tiktok', tab, id:1 });
  assert.equal(h.last('save_video'), undefined);
  assert.equal(h.$('#saveOriginal').disabled, true);
  h.preview = (extra = {}) => h.send({ evt:'preview', tab, attempt:1,
    url:chromium ? 'prism-ui://shell/preview/0123456789abcdef0123456789abcdef.webm' :
      'file:///C:/Test/.prism-0123456789abcdef/video.webm', ...extra });
  return h;
}

function floatingPreview() {
  const h = previewPage(true), video = h.$('#tikTokVideo');
  h.preview();
  h.host.document.pictureInPictureElement = video;
  h.host.document.exitPictureInPicture = async () => { h.host.document.pictureInPictureElement = null };
  video.onenterpictureinpicture();
  const tab = h.last('load').tab;
  assert.deepEqual(h.last('pin_preview'), {cmd:'pin_preview', tab, id:1});
  return {h, video, tab, leave() {
    h.host.document.pictureInPictureElement = null;
    video.onleavepictureinpicture();
  }};
}

test('a floating local preview survives Home and unrelated navigation until PiP exits', () => {
  const {h, video, tab, leave} = floatingPreview();
  h.select(1);
  assert.equal(h.host.activePop, null);
  h.tick(16 * 60000);
  assert.equal(h.last('probe_idle'), undefined);
  h.send({ evt:'popup', url:'https://example.test/' });
  h.send({ evt:'nav', tab:h.last('load').tab });
  assert.equal(video.played, true);
  assert.equal(video.reset, undefined);
  assert.equal(h.last('stop_tiktok'), undefined);
  assert.equal(h.commands.filter(m => m.cmd === 'pin_preview').length, 1);
  leave();
  assert.equal(video.played, false);
  assert.equal(video.reset, true);
  assert.deepEqual(h.last('stop_tiktok'), {cmd:'stop_tiktok', tab, id:1});
  assert.equal(h.last('unpin_preview'), undefined);
});

test('leaving PiP in the original panel keeps the preview usable until it is dismissed', () => {
  const {h, video, tab, leave} = floatingPreview();
  leave();
  assert.equal(video.played, true);
  assert.deepEqual(h.last('unpin_preview'), {cmd:'unpin_preview', tab, id:1});
  h.select(1);
  assert.equal(video.played, false);
  assert.deepEqual(h.last('stop_tiktok'), {cmd:'stop_tiktok', tab, id:1});
});

test('an owner navigation, tab close and browsing pause each release a detached preview', () => {
  for (const stop of [
    (h, tab) => h.send({evt:'nav', tab}),
    (h, tab) => h.send({evt:'tabClosed', tab}),
    h => { h.$('#pauseBrowsing').onclick(); h.flush() },
  ]) {
    const {h, video, tab} = floatingPreview();
    h.select(1);
    stop(h, tab);
    assert.equal(video.played, false);
    assert.equal(video.reset, true);
    assert.equal(h.host.document.pictureInPictureElement, null);
  }
});

test('play a failed post locally and save the selected original through the ordinary download path', () => {
  const h = previewPage(), video = h.$('#tikTokVideo');
  h.preview({ attempt: 9 });
  assert.equal(video.src, undefined);
  h.preview();
  assert.equal(video.played, true);
  assert.equal(h.$('#saveOriginal').disabled, false);
  h.$('#saveOriginal').onclick();
  assert.deepEqual(h.last('save_video'), { cmd:'save_video', tab:h.last('load').tab, id:1 });
  assert.equal(video.reset, true);
  assert.equal(video.played, false);
  assert.equal(h.host.activePop, null);
});

test('a remote preview URL is never loaded and closing or switching tabs cancels late responses', () => {
  for (const stop of [h => h.$('#closeTikTok').onclick(), h => h.select(1),
                     h => h.send({ evt:'nav', tab:h.last('load').tab })]) {
    const h = previewPage(), video = h.$('#tikTokVideo');
    h.preview({url:'https://bad.example/.prism-0123456789abcdef/video.webm'});
    assert.equal(video.src, undefined);
    stop(h);
    h.preview();
    assert.equal(video.src, undefined);
    assert.deepEqual(h.last('stop_tiktok'), { cmd:'stop_tiktok', tab:h.last('load').tab, id:1 });
  }
});

test('preview is opt-in and limited to a verified TikTok post', () => {
  const yt = mediaPage('youtube');
  assert.equal(yt.$('#playTikTok').hidden, true);
  yt.$('#playTikTok').onclick();
  assert.equal(yt.last('probe_media'), undefined);
  const h = mediaPage('tiktok');
  h.$('#playTikTok').onclick();
  h.reply({ link:'https://www.tiktok.com/@demo/video/1234?token=private' });
  assert.equal(h.last('play_tiktok'), undefined);
  assert.equal(h.last('save_video'), undefined);
});

test('a failed TikTok player still offers the verified public video for direct download', () => {
  const h = mediaPage('tiktok');
  h.$('#saveVideo').onclick();
  h.reply({ playbackError:true, duration:0, position:0, link:'https://www.tiktok.com/@demo/video/7545678912345678901' });
  assert.deepEqual(h.last('save_video'), { cmd:'save_video', tab:h.last('load').tab, id:1 });
  assert.equal(h.host.activePop, null);
  assert.equal(h.host.tabs.length, 2);
});

test('a missing feed player offers a second explicit action with a stripped public post link', () => {
  const h = mediaPage('tiktok'), $ = h.$;
  $('#playTikTok').onclick(); h.reply({site:null});
  assert.equal(h.host.activePop, $('#postP'));
  assert.equal(h.last('select_post'), undefined);
  assert.equal($('#postLink').value, '');
  const link = 'https://www.tiktok.com/@demo/video/7545678912345678901';
  for (const bad of [link + '/live', 'https://evil.example/?url=' + link, 'https://www.tiktok.com/@demo', 'file:///video', 'https://user@www.tiktok.com/@demo/video/123']) {
    $('#postLink').value = bad;
    $('#postPlay').onclick();
    assert.equal(h.last('select_post'), undefined);
  }
  $('#postLink').value = link + '?share=private#more';
  $('#postPlay').onclick();
  const tab = h.last('load').tab;
  assert.deepEqual(h.last('select_post'), {cmd:'select_post',tab,id:2,url:link});
  h.reply({attempt:2,link,duration:0,position:0,playbackError:true});
  assert.deepEqual(h.last('play_tiktok'), {cmd:'play_tiktok',tab,id:2});
});

test('a direct address can be explicitly saved when player detection fails', () => {
  const h = mediaPage('tiktok'), $ = h.$, tab = h.last('load').tab;
  const link = 'https://www.tiktok.com/@demo/video/123';
  h.send({ evt:'state', tab, url:link+'/?share=ignored', loading:false });
  $('#saveVideo').onclick(); h.reply({site:null});
  assert.equal($('#postLink').value, link);
  assert.equal(h.last('save_video'), undefined);
  $('#postSave').onclick();
  h.reply({attempt:2,link,duration:0,position:0,playbackError:true});
  assert.deepEqual(h.last('save_video'), {cmd:'save_video',tab,id:2});
});

test('missing timing is only permitted for an explicit failure on a validated TikTok post', () => {
  const failed = { playbackError:true, duration:0, position:0, link:'https://www.tiktok.com/@demo/video/7545678912345678901' };
  for (const extra of [{playbackError:false}, {duration:60}, {position:1}, {link:null},
    {link:'https://www.tiktok.com/@demo/video/0'}, {link:failed.link+'?campaign=1'},
    {link:'https://www.tiktok.com.invalid/@demo/video/7545678912345678901'}]) {
    const h = mediaPage('tiktok');
    h.$('#saveVideo').onclick();
    h.reply({ ...failed, ...extra });
    assert.equal(h.last('save_video'), undefined);
    assert.equal(h.$('#mediaNote').hidden, false);
  }
  const h = mediaPage('youtube');
  h.$('#saveVideo').onclick();
  h.reply(failed);
  assert.equal(h.last('save_video'), undefined);
  assert.equal(h.host.activePop, null);
  assert.equal(h.$('#mediaNote').hidden, false);
});

for (const state of ['playing','failed']) {
  test('explicit SnapTik action only copies the public link for a ' + state + ' player', async () => {
    const h = mediaPage('tiktok');
    let copied;
    h.host.navigator = { clipboard: { async writeText(link) { copied = link } } };
    h.$('#openSnap').onclick();
    const link = 'https://www.tiktok.com/@demo/video/7545678912345678901';
    h.reply(state === 'failed' ? { link, playbackError:true, duration:0, position:0 } : { link });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(copied, link);
    assert.equal(h.last('load').url, 'https://snaptik.app/');
    assert.equal(h.last('save_video'), undefined);
  });
}

test('no player, site lookalikes and stale replies cannot cause a save', () => {
  const h = mediaPage('tiktok');
  h.$('#saveVideo').onclick(); h.reply({site:null});
  assert.match(h.$('#mediaNote').textContent, /No video found/);
  assert.equal(h.$('#mediaNote').hidden, false);
  h.$('#saveVideo').onclick(); h.select(1); h.reply();
  assert.equal(h.last('save_video'), undefined);
  h.send({evt:'popup',url:'https://tiktok.com.other.test/'});
  assert.equal(h.$('#saveVideo').hidden, true);
});

test('cancel action, inconclusive, missing and flagged media downloads', () => {
  const h = mediaPage('tiktok');
  const msg = {evt:'download', id:2147483648, name:'clip.mp4'};
  h.send({...msg, media:true, state:'downloading'});
  h.rows[0].button.onclick();
  assert.deepEqual(h.last('cancel_video'), {cmd:'cancel_video', id:msg.id});
  for (const state of ['unscanned','threat','missing']) {
    h.send({...msg, state, held:state !== 'missing'});
    assert.equal(h.rows[0].removed, true);
    assert.doesNotMatch(h.rows[0].small.textContent, /clean|removed/i);
    assert.equal(h.rows[0].small.textContent.includes('Held files'), state !== 'missing');
  }
});

function filterCounts(h) {
  return Array.from(h.$('#shBars').innerHTML.matchAll(/<b>(\d+)<\/b>/g), m => Number(m[1]));
}

test('shield counts repeated request cancellations and labels each filter category', () => {
  const h = harness();
  assert.equal(h.$('#week span').textContent, '0 requests blocked this session');
  h.send({ evt: 'popup', url: 'https://www.tiktok.com/' });
  const { tab } = h.last('load');
  const before = h.commands.length;
  for (let i = 0; i < 40; i++) h.host.__prism.on({ evt: 'blocked', tab, kind: 1 });
  h.flush();
  assert.equal(h.commands.length, before);
  assert.deepEqual(filterCounts(h), [0, 40, 0]);
  assert.match(h.$('#shBars').innerHTML, /Tracking filters/);
  assert.equal(h.$('#shExplain').hidden, false);
  assert.equal(h.$('#shH').textContent, '40 requests blocked on this page');
  h.send({ evt: 'blocked', tab, kind: 0 });
  h.send({ evt: 'blocked', tab, kind: 2 });
  for (const kind of [null, '1', -1, 3]) h.send({ evt: 'blocked', tab, kind });
  h.send({ evt: 'blocked', tab: 999, kind: 0 });
  assert.deepEqual(filterCounts(h), [1, 40, 1]);
  assert.equal(h.$('#shieldN').textContent, 42);
  assert.equal(h.$('#shieldBtn').dataset.tip, '42 requests blocked on this page');
});

test('new pages reset only the page total and Home updates on background and worker blocks', () => {
  const h = harness();
  h.send({ evt: 'popup', url: 'https://page.test/' });
  const { tab } = h.last('load');
  h.send({ evt: 'blocked', tab, kind: 1 });
  assert.equal(h.$('#shH').textContent, '1 request blocked on this page');
  h.send({ evt: 'nav', tab });
  assert.equal(h.$('#shieldN').hidden, true);
  assert.deepEqual(filterCounts(h), [0, 0, 0]);
  h.select(1);
  h.send({ evt: 'blocked', tab: 0, kind: 0 });
  h.send({ evt: 'blocked', tab, kind: 2 });
  assert.deepEqual(filterCounts(h), [1, 1, 1]);
  assert.equal(h.$('#shH').textContent, '3 requests blocked this session');
  assert.equal(h.$('#week span').textContent, h.$('#shH').textContent);
  h.select(2);
  assert.deepEqual(filterCounts(h), [0, 0, 1]);
});

test('exemptions keep previous and threat blocks visible and use the same host scope as native', () => {
  const h = harness();
  h.send({ evt: 'popup', url: 'https://www.example.test:8443/path' });
  const { tab } = h.last('load');
  h.send({ evt: 'blocked', tab, kind: 1 });
  h.$('#shSw').onclick();
  assert.deepEqual(h.last('allow'), { cmd: 'allow', host: 'example.test', allow: true });
  h.send({ evt: 'blocked', tab, kind: 2, page: true });
  assert.deepEqual(filterCounts(h), [0, 1, 1]);
  assert.match(h.$('#shH').textContent, /Only threat filters apply on example\.test/);
  h.send({ evt: 'popup', url: 'https://example.test/other' });
  assert.equal(h.$('#shSw').attributes['aria-checked'], 'false');
  h.send({ evt: 'popup', url: 'https://www.bücher.test:8443/' });
  h.$('#shSw').onclick();
  assert.equal(h.last('allow').host, 'xn--bcher-kva.test');
  h.send({ evt: 'popup', url: 'http://[::1]:8080/' });
  h.$('#shSw').onclick();
  assert.equal(h.last('allow').host, '[::1]');
  h.send({ evt: 'popup', url: 'http://[::2]:8080/' });
  assert.equal(h.$('#shSw').attributes['aria-checked'], 'true');
});

test('filter readiness distinguishes fresh lists from partial or unavailable protection', () => {
  const h = harness();
  for (const loaded of [0,5,7]) {
    h.send({evt:'filters', loaded, fresh:loaded, total:7, rules:loaded*20});
    assert.equal(h.$('#filterStatus').dataset.warning, String(loaded !== 7));
  }
});

test('isolated benchmark opens a single loopback page', () => {
  const h = harness();
  h.send({evt:'net',benchmark:'https://example.org/'});
  assert.equal(h.last('load'), undefined);
  const url = 'http://127.0.0.1:41234/prism-benchmark';
  h.send({evt:'net',benchmark:url});
  assert.equal(h.host.tabs.length, 1);
  assert.equal(h.last('load').url, url);
});

test('shortcuts focus the visible search field, wrap through tabs and reopen closed tabs', () => {
  const h=harness({},true), ctx=h.host;
  for (const key of ['#omni','#q']) Object.assign(h.$(key),{
    focus(){this.focused=true}, select(){this.selected=true}, blur(){this.focused=false}
  });
  vm.runInContext(section('function selectTab(id','function closeTab(id)'),ctx);
  const shortcut=action=>h.send({evt:'shortcut',action});
  shortcut('focus_address');
  assert.ok(h.$('#q').selected);
  assert.ok(!h.$('#omni').selected);
  h.send({evt:'popup',url:'https://example.test/page'});
  const web=ctx.cur;
  shortcut('focus_address');
  assert.ok(h.$('#omni').selected);
  shortcut('new_tab');
  const third=ctx.cur;
  assert.equal(ctx.tabs.length,3);
  shortcut('next_tab');
  assert.equal(ctx.cur,1);
  shortcut('previous_tab');
  assert.equal(ctx.cur,third);
  shortcut('previous_tab');
  assert.equal(ctx.cur,web);
  shortcut('close_tab');
  assert.equal(ctx.tabs.length,2);
  shortcut('restore_tab');
  assert.equal(ctx.cur,web);
  assert.equal(ctx.tabs.length,3);
  assert.equal(ctx.current().q,'https://example.test/page');
  h.$('#edit').open=true;
  shortcut('close_tab');
  assert.equal(ctx.tabs.length,3);
});

test('Ctrl+F turns the address bar into a page search and Escape gives it back', () => {
  const h = harness({}, true);
  const field = h.$('#omni'), form = h.$('#omniF'), count = h.$('#findN');
  Object.assign(field, {value:'', focus() {}, select() {}, blur() {}});
  const key = (name, shiftKey = false) => {
    const e = {key:name, shiftKey, stopped:false, preventDefault() {}, stopImmediatePropagation() { this.stopped = true; }};
    form.onkeydown(e);
    return e.stopped;
  };
  // On Home there is no page to search.
  h.send({evt:'shortcut', action:'find'});
  assert.equal(h.last('find'), undefined);
  h.send({evt:'popup', url:'https://example.org/'});
  const tab = h.host.current().id;
  field.value = 'https://example.org/';
  h.send({evt:'shortcut', action:'find'});
  assert.equal(field.placeholder, 'Find on this page');
  assert.equal(field.value, '');
  assert.equal(h.$('#star').hidden, true);
  field.value = 'prism';
  form.oninput({stopImmediatePropagation() {}});
  const native = h.last('find').tab;
  assert.deepEqual(h.last('find'), {cmd:'find', tab:native, text:'prism', forward:true, next:false});
  h.send({evt:'found', tab:native, at:1, of:3});
  assert.equal(count.textContent, '1 of 3');
  assert.equal(key('Enter', true), true);
  assert.deepEqual(h.last('find'), {cmd:'find', tab:native, text:'prism', forward:false, next:true});
  h.send({evt:'found', tab:native, at:0, of:0});
  assert.equal(count.textContent, 'No matches');
  // Typing in the search never navigates.
  let prevented = false;
  form.onsubmit({preventDefault() { prevented = true; }, stopImmediatePropagation() {}});
  assert.equal(prevented, true);
  assert.equal(key('Escape'), true);
  assert.deepEqual(h.last('find_stop'), {cmd:'find_stop', tab:native, keep:false});
  assert.equal(field.placeholder, 'Search or enter an address');
  assert.equal(h.$('#star').hidden, false);
  // With the search closed, the address bar's own keys work again.
  assert.equal(key('Enter'), false);
  assert.equal(h.host.current().id, tab);
});

test('the shield panel offers Forget this site and shows permissions the site was given', () => {
  const h = harness({}, true);
  h.send({evt:'popup', url:'https://meet.example/'});
  h.host.togglePanel('shieldP');
  h.host.drawProtection();
  const native = h.last('site_info').tab;
  assert.equal(h.$('#forgetSite').hidden, false);
  h.send({evt:'site', tab:native, permissions:[{name:'Camera or microphone', allowed:true}, {name:'Location', allowed:false}]});
  assert.equal(h.$('#sitePerms').textContent, 'Camera or microphone: allowed. Location: blocked');
  assert.equal(h.$('#resetPerms').hidden, false);
  h.$('#resetPerms').onclick();
  assert.deepEqual(h.last('reset_permissions'), {cmd:'reset_permissions', tab:native});
  h.send({evt:'site', tab:native, permissions:[]});
  assert.equal(h.$('#sitePerms').hidden, true);
  assert.equal(h.$('#resetPerms').hidden, true);
  h.$('#forgetSite').onclick();
  assert.deepEqual(h.last('forget'), {cmd:'forget', tab:native});
  assert.equal(h.host.activePop, null);
});

test('open tabs come back after a restart unless the user switched it off', () => {
  const settings = {openTabs:['https://first.test/', 'https://second.test/a?b=1']};
  const h = harness(settings, true);
  assert.deepEqual(h.host.tabs.filter(t => t.s === 'web').map(t => t.q), ['https://first.test/', 'https://second.test/a?b=1']);
  assert.equal(h.$('#restoreTabs').attributes['aria-checked'], 'true');
  const off = {restoreTabs:false, openTabs:['https://first.test/']};
  const h2 = harness(off, true);
  assert.equal(h2.host.tabs.filter(t => t.s === 'web').length, 0);
  assert.equal(h2.$('#restoreTabs').attributes['aria-checked'], 'false');
});

test('private tabs load privately, leave no history or restore entry, and end with a clean-up', () => {
  const settings = {};
  const h = harness(settings, true);
  h.send({evt:'shortcut', action:'private_tab'});
  const t = h.host.current();
  assert.equal(t.private, true);
  t.s = 'web'; t.q = 'https://mail.example/inbox';
  h.host.load(t);
  assert.equal(h.last('load').private, true);
  // A link opened from it is private as well, a normal popup is not.
  h.send({evt:'popup', url:'https://mail.example/message', private:true});
  assert.equal(h.host.current().private, true);
  h.send({evt:'popup', url:'https://news.example/'});
  assert.equal(h.host.current().private, undefined);
  h.flush();
  assert.deepEqual(settings.openTabs, ['https://news.example/']);
  // Closing private tabs keeps them out of Reopen closed tab.
  const privateIds = h.host.tabs.filter(x => x.private).map(x => x.id);
  h.host.closeTab(privateIds[0]);
  assert.equal(h.last('private_end'), undefined);
  h.host.closeTab(privateIds[1]);
  assert.deepEqual(h.last('private_end'), {cmd:'private_end'});
  assert.ok(!h.host.closed.some(x => x.private));
  // Closing a normal tab does not end anything.
  const count = h.commands.filter(c => c.cmd === 'private_end').length;
  h.host.closeTab(h.host.tabs.find(x => x.s === 'web').id);
  assert.equal(h.commands.filter(c => c.cmd === 'private_end').length, count);
});
