'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { Worker } = require('node:worker_threads');
const { storeId, fetchCrx } = require('./store.cjs');
const { MAX_CRX_BYTES } = require('./crx.cjs');
const { scanExtension } = require('./scan-extension.cjs');

const valid = id => typeof id === 'string' && /^[a-p]{32}$/.test(id);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const clean = value => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').trim().slice(0,100);
const MAX_ITEMS = 32;

function extractAsync(bytes,id,destination) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(path.join(__dirname,'crx-worker.cjs'),{workerData:{bytes,id,destination}});
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(Error('Verification stopped.')));
  });
}

function describe(m,folder) {
  let name = clean(m.name);
  const placeholder = /^__MSG_([a-z0-9_@]+)__$/i.exec(name);
  if (placeholder) {
    name = 'Localized extension';
    for (const locale of ['en', 'en_US', m.default_locale]) {
      if (typeof locale !== 'string' || !/^[a-zA-Z_]{2,20}$/.test(locale)) continue;
      try {
        const file = path.join(folder,'_locales',locale,'messages.json');
        if (fs.statSync(file).size > 1024*1024) continue;
        const entry = JSON.parse(fs.readFileSync(file,'utf8'))[placeholder[1]];
        if (typeof entry?.message === 'string') { name = clean(entry.message); break; }
      } catch {}
    }
  }
  const access = new Set([...(m.permissions || []), ...(m.host_permissions || []),
    ...(m.optional_permissions || []), ...(m.optional_host_permissions || []),
    ...(m.content_scripts || []).flatMap(s => s.matches || [])]);
  for (const key of access) {
    if (typeof key !== 'string' || key.length > 200 || /[\p{Cc}\p{Cf}]/u.test(key)) throw Error();
    if (['proxy','nativeMessaging','debugger','management','vpnProvider'].includes(key)) return null;
  }
  const popup = (m.action || m.browser_action || m.page_action)?.default_popup;
  const popupPath = typeof popup === 'string' && /^\/?[\w./-]+\.html?$/i.test(popup) &&
    !popup.includes('..') ? popup.replace(/^\//,'') : '';
  return {name,version:clean(m.version),popupPath,access:[...access]};
}

// A store package is re-verified and unpacked into a new directory on every
// activation. Previously unpacked code, loose folders and URLs are never loaded.
function extensionManager({session, root, directory, scanner, online, emit, confirm, openPopup,
    download = (id,signal) => fetchCrx(id,{fetch:globalThis.fetch,signal,version:process.versions.chrome}),
    extract = extractAsync, scan = (folder,signal) => scanExtension(directory,scanner,folder,signal)}) {
  const installed = new Map(), active = new Map(), popups = new Map();
  let busy = false, closed = false, operation = null, message = '';
  const file = (id,ext) => path.join(root,id + '.' + ext);
  function ensureRoot() {
    if (!path.isAbsolute(root)) throw Error();
    fs.mkdirSync(root,{recursive:true,mode:0o700});
    if (!fs.lstatSync(root).isDirectory() || path.relative(root,fs.realpathSync.native(root))) throw Error();
  }
  function report(status = message) {
    message = status;
    const items = [...installed].map(([id,item]) => ({
      id,name:item.name,version:item.version,enabled:active.has(id),popup:!!active.get(id)?.popupPath,
    }));
    if (!closed) emit({evt:'extensions',items,busy,message});
  }
  function clearFolder(folder) {
    if (path.dirname(folder) !== root || !/^run-[0-9a-f]{32}$/.test(path.basename(folder))) return;
    try {
      if (!fs.lstatSync(root).isDirectory() || path.relative(root,fs.realpathSync.native(root))) return;
      if (fs.lstatSync(folder).isDirectory()) fs.rmSync(folder,{recursive:true,force:true});
    } catch { /* Retry cleanup on next start. */ }
  }
  function save(id,item) {
    const tmp = file(id,'json.' + crypto.randomUUID());
    fs.writeFileSync(tmp,JSON.stringify(item),{flag:'wx',mode:0o600});
    try { fs.renameSync(tmp,file(id,'json')); }
    finally { fs.rmSync(tmp,{force:true}); }
    installed.set(id,item);
  }
  function cached(id) {
    const name = file(id,'crx'), stat = fs.lstatSync(name);
    if (!stat.isFile() || stat.size > MAX_CRX_BYTES) throw Error();
    const bytes = fs.readFileSync(name);
    if (hash(bytes) !== installed.get(id).sha256) throw Error();
    return bytes;
  }
  function closePopup(id) {
    const wc = popups.get(id);
    popups.delete(id);
    if (wc && !wc.isDestroyed()) wc.close();
  }
  function unload(id) {
    closePopup(id);
    const item = active.get(id);
    if (!item) return;
    session.extensions.removeExtension(id);
    active.delete(id);
    clearFolder(item.folder);
  }
  async function activate(id,bytes,install,signal) {
    const folder = path.join(root,'run-' + crypto.randomBytes(16).toString('hex'));
    let added = false, loaded = false;
    try {
      message = 'Could not verify the package, its signatures or its contents.';
      const result = await extract(bytes,id,folder);
      signal.throwIfAborted();
      if (result.id !== id || result.sha256 !== hash(bytes)) throw Error();
      const info = describe(result.manifest,folder);
      if (!info) return 'This extension requests unsupported proxy, system or browser management access.';
      const {name,version,popupPath,access} = info;
      if (install) {
        report('Scanning extension files offline…');
        message = 'Installation stopped. The offline scan failed, found a threat or could not check every file.';
        const checked = await scan(folder,signal);
        if (checked !== result.files || !Number.isInteger(checked) || checked <= 0) throw Error();
        signal.throwIfAborted();
        const permissions = access.length ? access.slice(0,18).join('\n') : 'No listed permissions';
        const more = access.length > 18 ? '\nAnd ' + (access.length - 18) + ' more entries. Review the Store listing.' : '';
        const approved = await confirm('Add extension?', name + '  ' + version + '\n' + id +
          '\n\nExtensions may read or change web pages and share information with others. Only install extensions you trust.' +
          '\n\nRequested and optional access\n' + permissions + more, 'Add extension');
        if (!approved) return 'Installation canceled.';
        signal.throwIfAborted();
        // A crash before the metadata commit can leave an orphan package.
        // Recover only regular files in this item's private cache slot.
        if (!fs.existsSync(file(id,'json')) && fs.existsSync(file(id,'crx')) &&
            fs.lstatSync(file(id,'crx')).isFile()) fs.unlinkSync(file(id,'crx'));
        fs.writeFileSync(file(id,'crx'),bytes,{flag:'wx',mode:0o600});
        added = true;
      }
      signal.throwIfAborted();
      message = 'Prism could not load this extension. Some Chrome features are unavailable.';
      active.set(id,{folder,popupPath});
      const ext = await session.extensions.loadExtension(folder,{allowFileAccess:false});
      if (ext.id !== id) {
        session.extensions.removeExtension(ext.id);
        throw Error();
      }
      loaded = true;
      signal.throwIfAborted();
      save(id,{name,version,enabled:true,sha256:result.sha256});
      return 'Enabled. Reload existing pages to apply changes.';
    } catch (e) {
      if (loaded) session.extensions.removeExtension(id);
      active.delete(id);
      if (added) fs.rmSync(file(id,'crx'),{force:true});
      throw e;
    } finally {
      if (!active.has(id)) clearFolder(folder);
    }
  }
  async function restore() {
    if (busy || closed) return;
    busy = true;
    operation = new AbortController();
    let failed = false;
    try {
      ensureRoot();
      for (const entry of fs.readdirSync(root)) {
        if (entry.startsWith('run-')) clearFolder(path.join(root,entry));
        if (!/^[a-p]{32}\.json$/.test(entry) || installed.size >= MAX_ITEMS) continue;
        const id = entry.slice(0,32);
        try {
          const filename = file(id,'json'), stat = fs.lstatSync(filename);
          if (!stat.isFile() || stat.size > 4096) throw Error();
          const item = JSON.parse(fs.readFileSync(filename,'utf8'));
          if (!/^[a-f0-9]{64}$/.test(item.sha256) || typeof item.enabled !== 'boolean') throw Error();
          installed.set(id,{...item,name:clean(item.name),version:clean(item.version)});
          if (!item.enabled) continue;
          await activate(id,cached(id),false,operation.signal);
          if (!active.has(id)) failed = true;
        } catch { failed = true; }
        if (closed) break;
      }
    } catch { failed = true; }
    finally {
      operation = null;
      busy = false;
      report(failed ? 'Some extensions could not be verified or loaded. Remove them and reinstall from the Store.' : '');
    }
  }
  async function handle({action,id,input}) {
    if (closed) return;
    if (busy || action === 'list') return report();
    busy = true;
    operation = new AbortController();
    const {signal} = operation;
    let status;
    try {
      message = 'Could not change the local extension files.';
      ensureRoot();
      if (action === 'install') {
        id = storeId(input);
        if (!id) return void (status = 'Paste a Chrome Web Store detail link or a 32-letter extension ID.');
        if (installed.has(id)) return void (status = 'Already installed. Remove it first to install a newer version.');
        if (installed.size >= MAX_ITEMS) return void (status = 'Remove an extension before adding another.');
        if (!online()) return void (status = 'Resume browsing to download extensions.');
        if (!scanner?.verified) return void (status = 'Installation needs a verified offline scanner.');
        report('Downloading from the Chrome Web Store…');
        message = 'Could not download a signed package from the Chrome Web Store.';
        const bytes = await download(id,AbortSignal.any([signal,AbortSignal.timeout(60000)]));
        signal.throwIfAborted();
        report('Checking the Store and developer signatures…');
        status = await activate(id,bytes,true,signal);
      } else if (valid(id) && installed.has(id)) {
        const item = installed.get(id);
        if (action === 'remove') {
          if (!await confirm('Remove extension?',item.name + '\n' + id + '\nReload open pages after removal.','Remove')) {
            status = 'Removal canceled.';
            return;
          }
          unload(id);
          fs.rmSync(file(id,'json'),{force:true});
          installed.delete(id);
          fs.rmSync(file(id,'crx'),{force:true});
          status = 'Removed. Reload open pages to clear injected scripts.';
        } else if (action === 'disable') {
          save(id,{...item,enabled:false});
          unload(id);
          status = 'Disabled. Reload open pages to clear injected scripts.';
        } else if (action === 'enable' && !active.has(id)) {
          report('Verifying the saved extension…');
          message = 'The saved package changed or is unavailable. Remove it and reinstall from the Store.';
          status = await activate(id,cached(id),false,signal);
        } else if (action === 'popup' && active.get(id)?.popupPath) {
          if (!online()) return void (status = 'Resume browsing to open an extension.');
          closePopup(id);
          const url = 'chrome-extension://' + id + '/' + active.get(id).popupPath;
          const wc = openPopup({id,url});
          popups.set(id,wc);
          wc.once('destroyed',() => { if (popups.get(id) === wc) popups.delete(id); });
          message = 'This extension panel could not open.';
          try { await wc.loadURL(url); }
          catch (error) { closePopup(id); throw error; }
        }
      }
    } catch { status = signal.aborted ? 'Operation canceled.' : message; }
    finally { busy = false; operation = null; report(status || ''); }
  }
  function allowExtension(url,details) {
    const id = url.hostname;
    if (closed || !online() || url.protocol !== 'chrome-extension:' || !active.has(id) ||
        url.username || url.password || url.port) return false;
    if (details.resourceType !== 'mainFrame') return true;
    return !url.search && !url.hash && popups.has(id) && details.webContentsId === popups.get(id).id &&
      url.pathname === '/' + active.get(id).popupPath;
  }
  function pause() {
    operation?.abort();
    for (const id of popups.keys()) closePopup(id);
  }
  function close() { closed = true; pause(); }
  return {restore,handle,allowExtension,pause,close};
}

module.exports = {extensionManager};
