'use strict';
const { pdfViewer } = require('./policy.cjs');
const { stripTracking, upgrade } = require('./links.cjs');
const { privacyBlock, siteCheck } = require('./privacy.cjs');

// This hook belongs only to the session for remote tabs. The trusted shell
// uses a separate session. The Rust helper makes the actual filter decisions.
const TYPES = new Map([
  ['mainFrame', 'document'], ['subFrame', 'subdocument'], ['webSocket', 'websocket'],
  ...['script', 'stylesheet', 'font', 'media', 'image', 'xhr', 'ping'].map(k => [k, k]),
]);

// The helper can select a stale list, never an arbitrary fetch destination.
// Keep these pairs in sync with shield::LISTS (checked by the unit tests).
const LISTS = new Map([
  ['easylist.txt', 'https://easylist.to/easylist/easylist.txt'],
  ['ubo-filters.txt', 'https://ublockorigin.github.io/uAssets/filters/filters.txt'],
  ['easyprivacy.txt', 'https://easylist.to/easylist/easyprivacy.txt'],
  ['ubo-privacy.txt', 'https://ublockorigin.github.io/uAssets/filters/privacy.txt'],
  ['urlhaus.txt', 'https://malware-filter.gitlab.io/malware-filter/urlhaus-filter-online.txt'],
  ['phishing.txt', 'https://malware-filter.gitlab.io/malware-filter/phishing-filter.txt'],
  ['ubo-badware.txt', 'https://ublockorigin.github.io/uAssets/filters/badware.txt'],
]);
const MAX_LIST = 32 * 1024 * 1024;
const MAX_PENDING = 2048;

// The only writer of list_end. A failed transfer must never replace a good cache.
async function updateList(file, fetchList, send, signal) {
  const response = await fetchList(LISTS.get(file), {
    credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
    headers: { 'Accept-Encoding': 'identity' },
  });
  const header = key => response.headers.get(key);
  const mime = header('content-type')?.split(';')[0].trim().toLowerCase();
  const length = header('content-length');
  if (response.status !== 200 || !response.body || response.redirected ||
      header('content-range') !== null || !['text/plain', 'application/octet-stream'].includes(mime) ||
      (length !== null && (!/^\d+$/.test(length) || +length < 1 || +length > MAX_LIST))) return;

  signal.throwIfAborted();
  if (!send({ cmd: 'list_begin', file })) return;
  let committed = false;
  try {
    let size = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    // The UTF-8 decoder can carry up to three bytes into its next output.
    const stride = 32768 - 3;
    for await (const bytes of response.body) {
      size += bytes.byteLength;
      if (size > MAX_LIST) return;
      for (let i = 0; i < bytes.byteLength; i += stride) {
        signal.throwIfAborted();
        const text = decoder.decode(bytes.subarray(i, i + stride), { stream: true });
        if (text && !send({ cmd: 'list_chunk', file, text })) return;
      }
    }
    decoder.decode(); // Detect a truncated final code point.
    signal.throwIfAborted();
    // With compression Content-Length counts the encoded bytes. Fetch rejects
    // incomplete transfers; the byte limit above also applies after decoding.
    const encoding = header('content-encoding')?.toLowerCase();
    if (!size || (length !== null && (!encoding || encoding === 'identity') && +length !== size)) return;
    committed = send({ cmd: 'list_end', file });
    return committed;
  } finally {
    if (!committed) send({ cmd: 'list_abort' });
  }
}

function installShield({ session, send, emit, getSource, online, benchmark, fetchList = globalThis.fetch,
    allowExtension = () => false, extraSessions = [] }) {
  const benchmarkOrigin = benchmark && new URL(benchmark).origin;
  const pending = new Map();
  // Sites where the user switched the extra lists off. Mirrors the Rust set
  // so the built-in tracker baseline also steps aside there. Threats stay on.
  const allowedSites = new Set();
  const siteKey = address => {
    const u = URL.parse(address || '');
    return u && ['http:','https:'].includes(u.protocol) ?
      u.hostname.toLowerCase().replace(/\.+$/,'').replace(/^www\./,'') : '';
  };
  // HTTPS first. A page asked for over http:// is tried over https://. If
  // that fails, views asks the user before the plain address is used.
  const plainHosts = new Set(), upgrades = new Map();
  function tidy(url, view) {
    const secure = !plainHosts.has(url.hostname) && upgrade(url);
    const target = secure ? new URL(secure) : url;
    const clean = !allowedSites.has(siteKey(target.href)) && stripTracking(target);
    if (secure) upgrades.set(view, url.href);
    return clean || secure || null;
  }
  // The http:// address behind this view's failed https:// attempt.
  const plainAddress = view => upgrades.get(view) || null;
  const settled = view => { upgrades.delete(view); };
  function allowPlain(address) {
    const u = URL.parse(address || '');
    if (u?.protocol === 'http:') plainHosts.add(u.hostname);
  }
  function allow(hostName, on) {
    const key = String(hostName || '').toLowerCase().replace(/^www\./,'');
    if (!key || key.length > 253) return;
    if (on) allowedSites.add(key); else allowedSites.delete(key);
  }
  // Service workers, shared workers and other detached contexts have no tab.
  // They still pass every list, scoped to the site that started them.
  function ownerOf(view, request) {
    const owner = getSource(view, request);
    if (owner || !request.worker) return owner;
    return {tab:0, url:request.source};
  }
  let nextId = 0;
  let closed = false, paused = false;
  const active = () => !closed && !paused && online();

  function decision({ id, block, paused: corePaused }) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    // Only an explicit null permits a request. Missing or malformed replies,
    // a timeout, and shutdown fail closed without inflating the shield count.
    const owner = !corePaused && active() && ownerOf(item.view,item.request);
    // A navigation may replace a document while its last request is waiting
    // on a filter decision. Never transfer its streaming permissions.
    const live = owner?.tab === item.tab && (item.page || owner.generation === item.generation);
    // Bot checks (SoundCloud's DataDome) must run before a site accepts a
    // sign-in, like or comment. Ad and tracker lists never stop them.
    if (live && (block === 0 || block === 1) && siteCheck(item.request)) block = null;
    if (live && block === null) owner.remember?.(item.request);
    item.callback({ cancel: !live || block !== null });
    if (live && [0, 1, 2].includes(block)) {
      emit({ evt: 'blocked', tab: item.tab, page: item.page, kind: block });
    }
  }

  // Private tabs use a second session. The same checks cover both.
  const hook = handler => { for (const s of [session, ...extraSessions]) s.webRequest.onBeforeRequest(handler); };
  hook((details, callback) => {
    const deny = () => callback({ cancel: true });
    if (!active()) return deny();
    const url = URL.parse(details.url);
    if (!url || url.username || url.password) return deny();
    const kind = TYPES.get(details.resourceType) ?? 'other';
    const page = kind === 'document';
    if (benchmarkOrigin && url.origin !== benchmarkOrigin) return deny();
    // Keep extension code in the web session. Only a popup opened from the
    // trusted toolbar can load an extension as its main document.
    // The built-in PDF viewer loads its own files inside the tab.
    if (!page && pdfViewer(url)) return callback({ cancel: false });
    if (url.protocol === 'chrome-extension:') return callback({ cancel: !allowExtension(url,details) });
    // MSE players and local images may use non-network blob/data subresources.
    // Never let these or a local path become a top-level browsing destination.
    if (!page && (url.protocol === 'data:' ||
        (url.protocol === 'blob:' && /^https?:\/\//.test(url.origin)))) {
      return callback({ cancel: false });
    }
    if (!['http:', 'https:'].includes(url.protocol) &&
        !(kind === 'websocket' && ['ws:', 'wss:'].includes(url.protocol))) return deny();
    // Pages the user opens: prefer HTTPS and drop tracking parameters.
    if (details.resourceType === 'mainFrame' && details.method === 'GET' && !benchmarkOrigin) {
      const next = tidy(url, details.webContentsId);
      if (next) return callback({ redirectURL: next });
    }
    const request = {url,kind,method:details.method};
    if (!getSource(details.webContentsId, request)) {
      // No tab owns this request: a service worker, a worker or another
      // detached context. Use the page that started it as the first party.
      let frameURL = '';
      try { frameURL = details.frame?.top?.url || ''; } catch { /* The frame is already gone. */ }
      const top = URL.parse(frameURL) || URL.parse(details.referrer || '');
      request.worker = true;
      request.source = top && ['http:','https:'].includes(top.protocol) ? top.href : url.origin + '/';
    }
    checkRequest(details.webContentsId,request,details.url,callback);
  });

  function checkRequest(view,request,address,callback) {
    const deny = () => callback({ cancel: true });
    if (!active() || pending.size >= MAX_PENDING) return deny();
    const {url,kind} = request;
    const page = kind === 'document';
    const owner = ownerOf(view,request);
    // Background tabs and workers go through both privacy and Rust filters.
    if (!owner) return deny();
    const source = page ? address : owner.url;
    const reason = !allowedSites.has(siteKey(source)) && privacyBlock(url, source, kind);
    if (reason) {
      deny();
      if (reason === 'tracker') emit({evt:'blocked', tab:owner.tab, page, kind:1});
      return;
    }
    // Electron may reuse its request ID across redirects. Every redirect
    // needs a new check and late decisions must never match another URL.
    const id = ++nextId;
    const check = { cmd: 'check', id, url: address, source, kind };
    if (Buffer.byteLength(JSON.stringify(check)) >= 256 * 1024) return deny();
    const timer = setTimeout(() => decision({ id }), 10000);
    timer.unref();
    pending.set(id, {callback,timer,page,tab:owner.tab,generation:owner.generation,view,request});
    try {
      if (!send(check)) decision({ id });
    } catch { decision({ id }); }
  }

  // The startup message is advisory only. No fetching on startup, a stale
  // cache, network resume or a retry timer. Only the trusted UI can start it.
  const stale = new Set();
  let pump, transfer;
  function lists({ lists }) {
    if (closed || benchmarkOrigin || !Array.isArray(lists)) return;
    stale.clear();
    for (const entry of lists) {
      if (LISTS.has(entry?.file) && LISTS.get(entry.file) === entry.url) stale.add(entry.file);
    }
  }
  async function refresh(files, signal) {
    let received = 0;
    for (const file of files) {
      if (signal.aborted || !active()) break;
      try {
        if (await updateList(file, fetchList, send, AbortSignal.any([signal, AbortSignal.timeout(60000)]))) {
          received++;
          stale.delete(file);
        }
      } catch {
        // The helper keeps its last validated cache and reports active rules.
      }
    }
    if (!closed) emit({evt:'listRefresh', received, total:files.length, canceled:signal.aborted});
  }
  function refreshLists() {
    if (pump || benchmarkOrigin || !active()) return pump;
    transfer = new AbortController();
    pump = refresh(stale.size ? [...stale] : [...LISTS.keys()], transfer.signal)
      .finally(() => { transfer = null; pump = null; });
    return pump;
  }
  function setOnline(on) {
    paused = !on;
    if (on) return;
    transfer?.abort();
    for (const id of pending.keys()) decision({ id });
  }
  function close() {
    closed = true;
    stale.clear();
    setOnline(false);
    // Leave the hook installed so no request can escape during shutdown.
  }
  // Only a live native widget has a Symbol owner. Renderer IDs cannot
  // address one. Use the same pending queue and recheck ownership on reply.
  function playerRequest(owner,request,callback) {
    if (benchmarkOrigin || typeof owner!=='symbol' || request.url.protocol!=='https:' ||
        request.kind==='document') return callback({cancel:true});
    checkRequest(owner,request,request.url.href,callback);
  }
  return { decision, lists, refreshLists, setOnline, close, playerRequest, allow, plainAddress, settled, allowPlain };
}

module.exports = { installShield };
