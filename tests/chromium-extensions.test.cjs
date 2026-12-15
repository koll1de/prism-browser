'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { extensionManager } = require('../tools/chromium/app/extensions.cjs');
const { command } = require('../tools/chromium/app/policy.cjs');
const { privacyBlock } = require('../tools/chromium/app/privacy.cjs');

const id = 'abcdefghijklmnopabcdefghijklmnop';
const other = 'b'.repeat(32);
const bytes = Buffer.from('local test package');
const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
const listing = 'https://chromewebstore.google.com/detail/example/' + id + '?hl=en';
const popupUrl = 'chrome-extension://' + id + '/ui/panel.html';

// Keep real filesystem semantics for persistence and cleanup. The companion
// store, CRX and scanner tests exercise the boundaries mocked here.
function fixture(t) {
  const base = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'prism-extensions-'));
  const f = {
    root, online: true, scanner: {verified:true}, approve: true, events: [], calls: [],
    dialogs: [], loads: [], popups: [], removed: [],
    manifest: {
      name: 'Example', version: '1.2', action: {default_popup:'/ui/panel.html'},
      permissions: ['tabs'], optional_permissions: ['storage'],
      host_permissions: ['https://one.test/*'], optional_host_permissions: ['https://two.test/*'],
      content_scripts: [{matches:['https://three.test/*']}]
    },
    last: () => f.events.at(-1),
    files: () => fs.readdirSync(root).sort(),
    install: (input = listing) => f.manager.handle({action:'install',input}),
    action: (action, selected = id) => f.manager.handle({action,id:selected}),
    allow: (url, webContentsId, resourceType = 'mainFrame') =>
      f.manager.allowExtension(new URL(url), {webContentsId,resourceType}),
    pause: () => { f.online = false; f.manager.pause(); }
  };
  function step(stage) {
    f.calls.push(stage);
    if (f.pauseAt === stage) f.pause();
    if (f.failAt === stage) throw Error('private error ' + root);
  }
  const options = {
    root, scanner:f.scanner, online:() => f.online, emit:event => f.events.push(event),
    async download(selected, signal) {
      f.download = {selected,signal};
      step('download');
      if (f.wait) await f.wait;
      return bytes;
    },
    async extract(input, selected, folder) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(f.manifest));
      f.extracted = {input,selected,folder};
      step('verify');
      return {id:selected,sha256,manifest:f.manifest,files:1,...f.verdict};
    },
    async scan(folder, signal) {
      f.scanned = {folder,signal};
      step('scan');
      return 1;
    },
    async confirm(title, detail, button) {
      f.dialogs.push({title,detail,button});
      step('confirm');
      return f.approve;
    },
    session:{extensions:{
      async loadExtension(folder, options) {
        f.loads.push({folder,options});
        step('load');
        return {id:f.loadedId || id};
      },
      removeExtension(selected) { f.removed.push(selected); }
    }},
    openPopup({id, url}) {
      const wc = Object.assign(new EventEmitter(), {
        id:100 + f.popups.length, extension:id, url, closed:false,
        isDestroyed() { return this.closed; },
        close() { this.closed = true; this.emit('destroyed'); },
        async loadURL(target) { this.target = target; step('popup'); }
      });
      f.popups.push(wc);
      return wc;
    }
  };
  f.restart = async () => {
    f.manager.close();
    f.calls.length = 0;
    f.manager = extensionManager(options);
    await f.manager.restore();
  };
  f.manager = extensionManager(options);
  t.after(() => {
    f.manager.close();
    assert.equal(path.dirname(fs.realpathSync.native(root)), base);
    assert.match(path.basename(root), /^prism-extensions-[\w-]+$/);
    fs.rmSync(root, {recursive:true,force:true});
  });
  return f;
}

test('a Store install verifies signatures, scans the same folder and obtains consent before load', async t => {
  const f = fixture(t);
  await f.install();
  assert.deepEqual(f.calls, ['download','verify','scan','confirm','load']);
  assert.equal(f.download.selected, id);
  assert.equal(f.extracted.selected, id);
  assert.deepEqual(f.extracted.input, bytes);
  assert.equal(f.scanned.folder, f.extracted.folder);
  assert.deepEqual(f.loads, [{folder:f.scanned.folder,options:{allowFileAccess:false}}]);
  const {detail} = f.dialogs[0];
  for (const text of ['Example','1.2',id,'tabs','storage','one.test','two.test','three.test']) {
    assert.ok(detail.includes(text), text);
  }
  assert.equal(f.last().busy, false);
  assert.ok(f.events.some(e => e.busy));
  await f.action('list');
  assert.equal(f.last().evt, 'extensions');
  assert.deepEqual(f.last().items, [{id,name:'Example',version:'1.2',enabled:true,popup:true}]);
  assert.equal(f.last().message.includes(f.root), false);
  assert.deepEqual(fs.readFileSync(path.join(f.root, id + '.crx')), bytes);
  const metadata = JSON.parse(fs.readFileSync(path.join(f.root,id + '.json'), 'utf8'));
  assert.equal(metadata.sha256, sha256);
  assert.equal(metadata.enabled, true);
  f.calls.length = 0;
  await f.install(id);
  assert.match(f.last().message, /already installed/i);
  assert.deepEqual(f.calls, []);
});

test('extension IPC accepts only known actions and discards extraneous data', () => {
  const cmd = 'extensions';
  for (const msg of [{cmd,action:'list'}, {cmd,action:'install',input:id},
    ...['enable','disable','popup','remove'].map(action => ({cmd,action,id}))]) {
    assert.deepEqual(command({...msg,password:'discard',args:'discard',path:'discard'}), msg);
    assert.equal(command(msg,'http://127.0.0.1:8080/prism-benchmark'), null);
  }
  for (const msg of [{cmd,action:'load',id}, {cmd,action:'remove',id:'../file'},
    {cmd,action:'install',input:[]}, {cmd,action:'enable',id:id.toUpperCase()}]) {
    assert.equal(command(msg), null);
  }
});

test('Store assets load on Store pages and analytics stay blocked', () => {
  const store = 'https://chromewebstore.google.com/detail/example';
  const picture = new URL('https://chromewebstore.googleusercontent.com/asset.png');
  assert.equal(privacyBlock(picture,store,'image'), null);
  // Other sites are not cut off here. The Rust lists decide for them.
  assert.equal(privacyBlock(picture,'https://other.example/','image'), null);
  assert.equal(privacyBlock(new URL('https://www.google-analytics.com/collect'),store,'xhr'), 'tracker');
});

test('a verified package can replace an interrupted install only after approval', async t => {
  const f = fixture(t);
  const target = path.join(f.root,id+'.crx');
  fs.writeFileSync(target,'interrupted');
  f.approve = false;
  await f.install();
  assert.equal(fs.readFileSync(target,'utf8'),'interrupted');
  f.approve = true;
  await f.install();
  assert.deepEqual(fs.readFileSync(target),bytes);
  assert.equal(f.last().items[0].enabled,true);
});

test('invalid input, paused browsing and an unverified scanner stop before any download', async t => {
  const f = fixture(t);
  await f.install('https://unrelated.test/' + id);
  assert.match(f.last().message, /Store/);
  f.pause();
  await f.install();
  assert.match(f.last().message, /resume/i);
  f.online = true;
  f.scanner.verified = false;
  await f.install();
  assert.match(f.last().message, /scanner/i);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.files(), []);
});

for (const [label, overrides, expected] of [
  ['download failure', {failAt:'download'}, ['download']],
  ['invalid signature', {failAt:'verify'}, ['download','verify']],
  ['wrong verified ID', {verdict:{id:other}}, ['download','verify']],
  ['wrong verified digest', {verdict:{sha256:'0'.repeat(64)}}, ['download','verify']],
  ['incomplete scan', {failAt:'scan'}, ['download','verify','scan']],
  ['mismatched file count', {verdict:{files:2}}, ['download','verify','scan']],
  ['denied consent', {approve:false}, ['download','verify','scan','confirm']],
  ['load failure', {failAt:'load'}, ['download','verify','scan','confirm','load']],
  ['mismatched runtime ID', {loadedId:other}, ['download','verify','scan','confirm','load']]
]) {
  test('installation rolls back after ' + label, async t => {
    const f = Object.assign(fixture(t), overrides);
    await f.install();
    assert.deepEqual(f.calls, expected);
    assert.equal(f.last().busy, false);
    assert.deepEqual(f.last().items, []);
    assert.ok(f.last().message);
    assert.doesNotMatch(f.last().message, /private error/);
    assert.deepEqual(f.files(), []);
    assert.equal(f.allow(popupUrl, 1, 'script'), false);
    if (f.loadedId) assert.deepEqual(f.removed, [other]);
  });
}

test('proxy and other system-level permissions are refused even as optional requests', async t => {
  const f = fixture(t);
  for (const key of ['permissions','optional_permissions']) {
    for (const permission of ['proxy','nativeMessaging','debugger','management','vpnProvider']) {
      f.manifest = {name:'Unsafe', version:'1', [key]:[permission]};
      f.calls.length = 0;
      await f.install();
      assert.deepEqual(f.calls, ['download','verify']);
      assert.match(f.last().message, /unsupported|proxy/i);
      assert.deepEqual(f.files(), []);
    }
  }
});

test('an in-flight download is exclusive and receives the pause signal', async t => {
  const f = fixture(t);
  const wait = Promise.withResolvers();
  f.wait = wait.promise;
  const pending = f.install();
  try {
    await f.install(other);
    await f.action('list');
    assert.equal(f.last().busy, true);
    assert.deepEqual(f.calls, ['download']);
    f.pause();
    assert.equal(f.download.signal.aborted, true);
  } finally {
    wait.resolve();
    await pending;
  }
  assert.deepEqual(f.calls, ['download']);
  assert.equal(f.last().busy, false);
  assert.deepEqual(f.files(), []);
});

for (const stage of ['verify','scan','confirm','load']) {
  test('pausing during ' + stage + ' aborts activation and removes pending code', async t => {
    const f = fixture(t);
    f.pauseAt = stage;
    await f.install();
    assert.equal(f.calls.at(-1), stage);
    if (stage === 'scan') assert.equal(f.scanned.signal.aborted, true);
    if (stage === 'load') assert.deepEqual(f.removed, [id]);
    assert.equal(f.last().busy, false);
    assert.deepEqual(f.last().items, []);
    assert.deepEqual(f.files(), []);
  });
}

test('disable, enable and removal persist, re-verifying fresh code without downloading again', async t => {
  const f = fixture(t);
  await f.install();
  const initial = f.loads[0].folder;
  await f.action('disable');
  assert.deepEqual(f.removed, [id]);
  assert.equal(fs.existsSync(initial), false);
  assert.equal(f.last().items[0].enabled, false);
  assert.equal(f.last().items[0].popup, false);
  await f.restart();
  assert.deepEqual(f.calls, []);
  assert.equal(f.last().items[0].enabled, false);
  await f.action('enable');
  assert.equal(f.last().items[0].enabled, true);
  assert.ok(f.calls.indexOf('verify') >= 0 && f.calls.indexOf('verify') < f.calls.indexOf('load'));
  assert.ok(!f.calls.includes('download'));
  const enabled = f.loads.at(-1).folder;
  fs.writeFileSync(path.join(enabled,'unexpected.js'), 'unused');
  await f.restart();
  assert.equal(f.last().items[0].enabled, true);
  assert.notEqual(f.loads.at(-1).folder, enabled);
  assert.equal(fs.existsSync(enabled), false);
  assert.equal(fs.existsSync(path.join(f.loads.at(-1).folder,'unexpected.js')), false);
  assert.ok(f.calls.includes('verify') && !f.calls.includes('download'));
  f.approve = false;
  await f.action('remove');
  assert.equal(f.last().items[0].enabled, true);
  f.approve = true;
  await f.action('remove');
  assert.deepEqual(f.removed, [id,id]);
  assert.deepEqual(f.last().items, []);
  assert.deepEqual(f.files(), []);
  await f.restart();
  assert.deepEqual(f.last().items, []);
});

test('a modified cached package cannot load on startup or explicit enable', async t => {
  const f = fixture(t);
  await f.install();
  fs.writeFileSync(path.join(f.root,id + '.crx'), 'changed');
  await f.restart();
  assert.equal(f.last().items[0].enabled, false);
  assert.match(f.last().message, /verified|reinstall/i);
  await f.action('enable');
  assert.equal(f.last().items[0].enabled, false);
  assert.match(f.last().message, /changed|reinstall/i);
  assert.deepEqual(f.calls, []);
  assert.equal(f.allow(popupUrl, 1, 'script'), false);
  await f.action('remove');
  assert.deepEqual(f.files(), []);
});

test('a popup is scoped to its exact extension, path, live window and browsing state', async t => {
  const f = fixture(t);
  await f.install();
  assert.equal(f.allow(popupUrl, 100), false);
  await f.action('popup');
  const wc = f.popups[0];
  assert.equal(wc.extension, id);
  assert.equal(wc.target, popupUrl);
  assert.equal(f.allow(popupUrl, wc.id), true);
  assert.equal(f.allow(popupUrl, wc.id+1), false);
  for (const url of [popupUrl.replace(id, other), popupUrl.replace(id,id + ':99'),
    popupUrl.replace(id, 'user:secret@' + id), popupUrl + '?extra=1', popupUrl + '#another',
    popupUrl.replace('panel','another'), popupUrl.replace('chrome-extension:', 'https:')]) {
    assert.equal(f.allow(url, wc.id), false, url);
  }
  await f.action('popup');
  assert.equal(wc.closed, true);
  assert.equal(f.allow(popupUrl, wc.id), false);
  const second = f.popups[1];
  assert.equal(f.allow(popupUrl, second.id), true);
  f.pause();
  assert.equal(second.closed, true);
  assert.equal(f.allow(popupUrl, second.id, 'script'), false);
  await f.action('popup');
  assert.equal(f.popups.length, 2);
  f.online = true;
  assert.equal(f.allow(popupUrl, second.id), false);
  await f.action('popup');
  await f.action('disable');
  assert.equal(f.popups[2].closed, true);
  assert.equal(f.allow(popupUrl, f.popups[2].id, 'script'), false);
});

test('a failed popup load closes its window and revokes frame access', async t => {
  const f = fixture(t);
  await f.install();
  f.failAt = 'popup';
  await f.action('popup');
  const wc = f.popups[0];
  assert.equal(wc.closed, true);
  assert.equal(f.allow(popupUrl, wc.id), false);
  assert.equal(f.last().busy, false);
  assert.match(f.last().message, /could not open/i);
  assert.doesNotMatch(f.last().message, /private error/);
});

test('external and traversing popup paths cannot open panels', async t => {
  const f = fixture(t);
  for (const popup of ['https://unrelated.test/panel.html', '../panel.html', 'ui/%2e%2e/panel.html']) {
    f.manifest.action.default_popup = popup;
    await f.install();
    assert.equal(f.last().items[0].popup, false);
    await f.action('popup');
    assert.equal(f.popups.length, 0);
    await f.action('remove');
  }
});

test('restoring an enabled extension fails closed on a signature error even if the cached hash matches', async t => {
  const f = fixture(t);
  await f.install();
  f.failAt = 'verify';
  await f.restart();
  assert.deepEqual(f.calls, ['verify']);
  assert.equal(f.last().items[0].enabled, false);
  assert.equal(f.last().items[0].popup, false);
  assert.equal(f.allow(popupUrl, 1, 'script'), false);
  assert.deepEqual(f.files(), [id + '.crx', id + '.json']);
});
