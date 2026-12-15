// Prism native bridge.
//
// prism.html is the interface. On its own it simulates pages. Inside the Rust
// app (the page address ends in ?native=1) this script hands real browsing to
// Chromium: every web page is drawn by a native view placed over #page.
//
// UI -> Rust: console.log('\u0001prism:' + JSON). Rust only listens to the
//             interface page, never to websites.
// Rust -> UI: window.__prism.on(message)
(() => {
  if (!new URLSearchParams(location.search).has('native')) return;

  const views = prismViews();
  function send(msg) {
    if (msg.tab !== undefined) {
      const handle = msg.cmd === 'load' ? views.acquire(msg.tab) : views.handle(msg.tab);
      if (!handle) return;
      msg = { ...msg, tab: handle };
    }
    if (window.prismHost) window.prismHost.send(msg);
    else console.log('\u0001prism:' + JSON.stringify(msg));
  }
  const live = new Map(); // tab id -> {url, title, loading, back, fwd, blocked:[ads, trackers, threats]}
  const state = id => {
    if (!live.has(id)) live.set(id, { url: '', title: '', loading: false, back: false, fwd: false, blocked: [0, 0, 0] });
    return live.get(id);
  };
  const sessionBlocked = [0, 0, 0]; // Same filter order as Kind::index in shield.
  let doh = false, systemDns = false;
  document.documentElement.classList.add('native');

  // Keep explicit local addresses local. A bare word is a search, while an
  // explicit scheme can name an intranet host without a public suffix.
  parseURL = function (input) {
    const v = String(input).trim();
    if (!v || /[\u0000-\u001f\u007f\\]/.test(v)) return null;
    const explicit = /^https?:\/\//i.test(v);
    if (!explicit && /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return null;
    const authority = (explicit ? v.slice(v.indexOf('//') + 2) : v).split(/[/?#]/, 1)[0];
    if (!authority || /[@\s]/.test(authority)) return null;
    try {
      const url = new URL(explicit ? v : 'https://' + v);
      if (!url.hostname || url.username || url.password) return null;
      if (!explicit && !url.hostname.includes('.') && url.hostname !== 'localhost' &&
          !url.hostname.startsWith('[')) return null;
      return url;
    } catch { return null }
  };

  // A rejected URL, local path or pasted login must never become a search.
  const looksLikeAddress = /^(?:[^\s/?#]*[:@]|[^\s/?#]*\/|[\\[]|[^\s./?#]+\.[^\s/?#]*(?:[/?#]|$)|[a-z][\w+.-]*\s*:\/\/)/i;
  const ddg = q => 'https://duckduckgo.com/?q=' + encodeURIComponent(q);
  resolve = function (input) {
    const v = String(input).trim();
    if (!v) return null;
    const low = v.toLowerCase();
    if (low === sites.loop.u) return { s: 'loop', q: '' };
    if (['prism://home', 'prism://home/', 'about:blank'].includes(low)) return { s: 'newtab', q: '' };
    const url = parseURL(v);
    if (url) return { s: 'web', q: url.href };
    if (looksLikeAddress.test(v) || /[\u0000-\u001f\u007f\\]/.test(v) || !v.isWellFormed()) {
      toast('Check the address. Use HTTP or HTTPS without a login.');
      return null;
    }
    return { s: 'web', q: ddg(v) };
  };

  // Titles and addresses of real pages come from Chromium.
  const baseInfo = info;
  info = function (t) {
    if (t.s !== 'web') return baseInfo(t);
    const n = t.id ? live.get(t.id) : null;
    let url = null;
    try { url = new URL((n && n.url) || t.q) } catch { }
    return {
      ...sites.web,
      t: (n && n.title) || (url ? url.hostname : t.q),
      u: url ? displayURL(url) : t.q,
      b: n ? n.blocked : [0, 0, 0],
    };
  };

  // The native view covers this empty area.
  const baseContent = content;
  content = function (t) {
    return t.s === 'web' ? '<div class="nativeHole" aria-hidden="true"></div>' : baseContent(t);
  };

  const baseStop = stop;
  stop = function (t) {
    const n = live.get(t.id);
    if (t.s === 'web' && n && n.loading) send({ cmd: 'stop', tab: t.id });
    baseStop(t);
  };

  const baseLoad = load;
  load = function (t) {
    views.cancel(t.id);
    if (t.s !== 'web') {
      views.release(t.id);
      live.delete(t.id);
      baseLoad(t);
      return;
    }
    baseStop(t);
    if (vpn) {
      // go() already pushed the previous page onto the shell stack. Chromium
      // owns web-to-web navigation inside a view, including redirects.
      const previous = t.back?.at(-1);
      if (views.handle(t.id) && previous?.s === 'web' && previous.q !== t.q &&
          previous.q === live.get(t.id)?.url) t.back.pop();
      pending.set(t.id, 0);
      Object.assign(state(t.id), { url: t.q, loading: true });
      send({ cmd: 'load', tab: t.id, url: t.q, ...(t.private ? { private: true } : {}) });
    }
    draw();
  };

  // Back and forward use Chromium's own history while a page has one.
  const baseMove = move;
  move = function (direction) {
    const t = current(), n = live.get(t.id);
    if (t.s === 'web' && n && (direction === 'back' ? n.back : n.fwd)) {
      closePops();
      t.address = null;
      send({ cmd: direction === 'back' ? 'back' : 'forward', tab: t.id });
      return;
    }
    baseMove(direction);
  };

  // Fullscreen is controlled by the window host. A site cannot request it
  // through the shell, and neither the page nor a script handles F11.
  let pageFull = false;
  function displayFullButton() {
    if (!window.prismHost) return;
    const b = $('#pageFull');
    $('#fullBar').hidden = !pageFull;
    $('#win').inert = pageFull;
    if (pageFull) {
      const tab = current();
      let site = '';
      try { site = new URL(live.get(tab.id)?.url || tab.q).host; } catch {}
      $('#fullSite').textContent = site;
    }
    const hidden = current().s !== 'web' || !vpn;
    if (b.hidden !== hidden) b.hidden = hidden;
    const label = pageFull ? 'Exit full screen (Esc)' : 'Full screen (F11)';
    if (b.dataset.tip === label) return;
    b.dataset.tip = label;
    b.setAttribute('aria-label', label);
    b.setAttribute('aria-pressed',String(pageFull));
    b.innerHTML = '<svg class="ui" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
      (pageFull ? 'M9 3v6H3m18 0h-6V3M3 15h6v6m6 0v-6h6' : 'M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5') + '"/></svg>';
  }
  if (window.prismHost) {
    $('#win').insertAdjacentHTML('afterend',
      '<div id="fullBar" hidden><span id="fullSite" dir="ltr"></span>' +
      '<button type="button" id="exitFull" aria-keyshortcuts="Escape F11">' +
      '<svg class="ui" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v6H3m18 0h-6V3M3 15h6v6m6 0v-6h6"/></svg>' +
      'Exit full screen</button></div>');
    $('#exitFull').onclick = () => {
      if (pageFull) send({cmd:'window',action:'fullscreen'});
    };
    $('#menuBtn').insertAdjacentHTML('beforebegin',
      '<button class="tool" type="button" id="pageFull" aria-keyshortcuts="F11" hidden></button>');
    $('#pageFull').onclick = () => {
      if (current().s !== 'web' || !vpn) return;
      closePops();
      send({cmd:'window',action:'fullscreen'});
    };
    displayFullButton();
  }
  const baseDrawNav = drawNav;
  drawNav = function () {
    baseDrawNav();
    displayFullButton();
    const t = current(), n = live.get(t.id);
    // The URL scheme alone does not establish a site's identity or trust.
    const scheme = $('#scheme');
    if (t.s === 'web') {
      const http = /^http:\/\//i.test(n?.url || t.q);
      scheme.innerHTML = icon('globe');
      scheme.dataset.tip = http ? 'HTTP connection is not encrypted' : 'HTTPS address';
      scheme.setAttribute('aria-label', scheme.dataset.tip);
    } else {
      delete scheme.dataset.tip;
      scheme.removeAttribute?.('aria-label');
    }
    if (t.s === 'web' && n) {
      if (n.back) $('#back').disabled = false;
      if (n.fwd) $('#fwd').disabled = false;
    }
  };

  // Counts on the shield come from the real blocker.
  function soundCloudTab() {
    const t=current();
    return vpn && t.s==='web' &&
      /^https:\/\/(?:(?:www|secure)\.)?soundcloud\.com\//i.test(live.get(t.id)?.url || '');
  }
  // Permissions this site was given, with a way to take them back.
  let siteAsked = 0;
  function drawSite(permissions) {
    const note = $('#sitePerms');
    if (!note) return;
    const list = Array.isArray(permissions) ? permissions : [];
    note.textContent = list.map(p => p.name + (p.allowed ? ': allowed' : ': blocked')).join('. ');
    note.hidden = $('#resetPerms').hidden = !list.length;
  }
  const baseDrawProtection = drawProtection;
  drawProtection = () => {
    baseDrawProtection(sessionBlocked);
    if (window.prismHost) {
      const host = hostOf(current());
      const checks = $('#soundCloudChecks');
      if (checks) {
        checks.hidden = !soundCloudTab();
        if (!checks.hidden) $('#checkReason').hidden = !live.get(current().id)?.checkBlocked;
      }
      if (host && vpn && disabledHosts.has(host)) {
        $('#shH').textContent = 'Ad and tracker blocking is off for ' + host +
          '. Threat checks remain on.';
      }
      const web = vpn && current().s === 'web';
      if ($('#forgetSite')) $('#forgetSite').hidden = !web;
      if (!web) drawSite([]);
      else if (activePop === $('#shieldP') && Date.now() - siteAsked > 1000) {
        siteAsked = Date.now();
        send({cmd:'site_info', tab:current().id});
      }
    }
  };
  let shieldQueued = false;
  function refreshShield() {
    if (shieldQueued) return;
    shieldQueued = true;
    requestAnimationFrame(() => {
      shieldQueued = false;
      drawProtection();
      if (current().s === 'newtab') drawSessionCount();
    });
  }
  function drawSessionCount() {
    const text = $('#week span');
    if (text) text.textContent = blockedRequests(sessionBlocked) + ' this session';
  }

  // Open tabs come back after a restart. Prism stores their addresses on this
  // device, never page contents. The Memory saver panel can switch it off.
  let mode = getLocal('memoryMode', 'off');
  if (!['balanced', 'gaming'].includes(mode)) mode = 'off';
  let restore = getLocal('restoreTabs', true) !== false;
  let saved = '';
  function saveTabs() {
    if (!restore) return;
    const urls = sessionURLs(tabs.filter(t => t.s === 'web' && !t.private).map(t => t.q));
    const key = JSON.stringify(urls);
    if (key !== saved) {
      saveLocal('openTabs', urls);
      saved = key;
    }
  }

  $('#menuP .about').insertAdjacentHTML('beforebegin',
    '<button data-panel="memoryP">' + icon('sliders') + 'Memory saver<span class="menuValue" id="modeName"></span></button>');
  $('#menuP').insertAdjacentHTML('afterend', `
    <section class="pop" hidden id="memoryP" tabindex="-1" role="dialog" aria-labelledby="memoryTitle">
      <h2 id="memoryTitle">${icon('sliders')}Memory saver</h2>
      <label class="switchRow">Mode
        <select id="idleMode">
          <option value="off">Off</option>
          <option value="balanced">Balanced (15 min)</option>
          <option value="gaming">Gaming (2 min)</option>
        </select>
      </label>
      <p class="note">Idle tabs reload when opened. Unsaved changes may be lost.</p>
      <div class="switchRow"><span>Keep this tab awake</span>
        <button id="keepAwake" class="sw" role="switch" aria-label="Keep this tab awake"></button></div>
      <div class="switchRow"><span>Restore tabs on startup</span>
        <button id="restoreTabs" class="sw" role="switch" aria-label="Restore tabs on startup"></button></div>
      <p class="note">Saves up to 100 full URLs on this device.</p>
      <p id="memorySummary" role="status"></p>
      <div class="actions"><button class="btn" data-action="done">Done</button></div>
    </section>`);

  function drawMemory() {
    const t = current();
    $('#modeName').textContent = { off: 'Off', balanced: 'Balanced', gaming: 'Gaming' }[mode];
    $('#idleMode').value = mode;
    $('#keepAwake').disabled = t.s !== 'web';
    $('#keepAwake').setAttribute('aria-checked', String(t.s === 'web' && !!t.keepAwake));
    $('#restoreTabs').setAttribute('aria-checked', String(restore));
    const web = tabs.filter(t => t.s === 'web');
    const active = web.filter(t => views.handle(t.id)).length;
    $('#memorySummary').textContent = active + ' loaded, ' + (web.length - active) + ' waiting to load';
  }
  $('#idleMode').onchange = e => {
    mode = e.target.value;
    saveLocal('memoryMode', mode);
    views.cancelAll();
    scheduleCheck();
    drawMemory();
    resumeGlass();
  };
  $('#keepAwake').onclick = () => {
    const t = current();
    t.keepAwake = !t.keepAwake;
    views.cancel(t.id);
    drawMemory();
  };
  $('#restoreTabs').onclick = () => {
    restore = !restore;
    saveLocal('restoreTabs', restore);
    if (restore) saveTabs();
    else {
      saved = '';
      try { localStorage.removeItem('prism.v1.openTabs') }
      catch { toast('Could not clear saved tab addresses') }
    }
    drawMemory();
  };

  const animateGlass = glassTick;
  glassTick = function (ts) {
    if (mode === 'gaming' && current().s === 'web') {
      frameId = 0;
      return;
    }
    animateGlass(ts);
  };

  function conditions() {
    return { selected: cur, online: vpn, mode, now: performance.now(), busy: downloads.some(d => d.p < 100) };
  }
  let timer;
  function scheduleCheck() {
    clearInterval(timer);
    if (mode === 'off') return;
    timer = setInterval(() => {
      const env = conditions();
      // Limit simultaneous DevTools registrations and avoid revisiting the
      // same ineligible tabs on every tick.
      let count = 0;
      for (const t of tabs) {
        const n = live.get(t.id);
        if (!n || env.now < n.retryAfter || media.presenting(t.id)) continue;
        const msg = views.probe(t, n, env);
        if (!msg) continue;
        n.retryAfter = env.now + 120000;
        send(msg);
        if (++count === 4) break;
      }
    }, 15000);
  }
  // Private tabs: in-memory cookies and storage, no history, not restored
  // after a restart and not offered by Reopen closed tab.
  paths.private = '<path d="M2.5 11h19"/><path d="M5 11l1.6-5.2A1.5 1.5 0 0 1 8 4.8h8a1.5 1.5 0 0 1 1.4 1L19 11"/>' +
    '<circle cx="7" cy="16" r="3"/><circle cx="17" cy="16" r="3"/><path d="M10 16c1.3-.8 2.7-.8 4 0"/>';
  function newPrivateTab() {
    if (!window.prismHost) return;
    closePops();
    snapshot();
    const t = makeTab();
    t.private = true;
    tabs.push(t);
    cur = t.id;
    draw();
    $('#q')?.focus();
  }
  if (window.prismHost) {
    $('#menuP [data-action="new"]').insertAdjacentHTML('afterend',
      '<button id="privateTab" aria-keyshortcuts="Control+Shift+N">' + icon('private') + 'New private tab</button>');
    $('#privateTab').onclick = newPrivateTab;
  }
  const baseRemember = remember;
  remember = function (t) {
    if (!t.private) baseRemember(t);
  };
  const baseCloseTab = closeTab;
  closeTab = function (id) {
    const t = tabs.find(x => x.id === id);
    baseCloseTab(id);
    if (!t?.private) return;
    const i = closed.indexOf(t);
    if (i >= 0) closed.splice(i, 1);
    if (!tabs.some(x => x.private)) send({ cmd: 'private_end' });
  };
  const renderTabs = drawTabs;
  drawTabs = function () {
    renderTabs();
    for (const t of tabs) {
      if (!t.private) continue;
      const hit = $('#tab-' + t.id);
      if (!hit) continue;
      const el = hit.closest('.tab');
      el.classList.add('private');
      const gem = el.querySelector?.('.gem');
      if (gem && el.dataset.ic !== 'private') {
        el.dataset.ic = 'private';
        gem.innerHTML = icon('private');
      }
      hit.dataset.tip = 'Private: ' + hit.dataset.tip;
      hit.setAttribute('aria-label', hit.dataset.tip);
    }
    for (const t of tabs) {
      if (t.s !== 'web' || cur === t.id || views.handle(t.id)) continue;
      const hit = $('#tab-' + t.id);
      if (!hit) continue;
      hit.closest('.tab').classList.add('deferred');
      hit.dataset.tip += ' (loads when selected)';
      hit.setAttribute('aria-label', hit.dataset.tip);
    }
  };

  // Menus share space with the live view. Only a locked or minimized window
  // should cover the current page completely.
  let queued = 0, onHome = false;
  function sync() {
    queued = 0;
    media.refresh();
    drawSessionCount();
    const t = current();
    const show = t.s === 'web' && vpn && $('#rest').hidden && $('#lock').hidden;
    const rect = prismPageRect($('#page').getBoundingClientRect(), show);
    const handles = views.reconcile(tabs, cur, vpn, performance.now());
    const webIds = new Set(tabs.filter(t => t.s === 'web').map(t => t.id));
    for (const id of live.keys()) if (!webIds.has(id)) live.delete(id);
    const player = window.prismHost ? {
      home:t.s === 'newtab' && $('#rest').hidden && $('#lock').hidden && !$('#win').hidden,
      horizontal:!$('#win').classList.contains('vertical'),
      panel:!!activePop || !$('#context').hidden || !!$('#suggestions:not([hidden])'),
      motion:movingAllowed(),scrollbar:prefs.scrollbar,
      playerOpacity:['custom','video'].includes(prefs.wall) ? prefs.buttonOpacity : null,
      playerLight:$('#playerGlass').classList.contains('lightPhoto'),
    } : {};
    onHome = player.home === true;
    send({ cmd: 'sync', ...handles, show, rect, modal: $('#edit').open, ...player });
    saveTabs();
    if (activePop?.id === 'memoryP' || activePop?.id === 'menuP') drawMemory();
  }

  function soon() {
    if (!queued) queued = requestAnimationFrame(sync);
  }
  for (const name of ['draw', 'drawTabs', 'closeTab', 'setVpn', 'closePops', 'togglePanel', 'setLayout']) {
    const base = window[name];
    if (typeof base !== 'function') continue;
    window[name] = function (...args) {
      const out = base.apply(this, args);
      // Hand off the Home player and the website together. A delayed frame
      // must not allow playback to bring the player back during this switch.
      if (name === 'draw' && onHome && current().s !== 'newtab') {
        cancelAnimationFrame(queued);
        sync();
      } else soon();
      return out;
    };
  }
  new ResizeObserver(soon).observe($('#page'));
  new MutationObserver(soon).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden', 'open'] });
  addEventListener('resize', soon);
  if (window.prismHost) {
    new MutationObserver(soon).observe($('#playerGlass'),{attributes:true,attributeFilter:['class']});
    new MutationObserver(soon).observe($('#win'),{attributes:true,attributeFilter:['data-wall']});
    $('#buttonOpacity').addEventListener('input',soon);
    $('#scrollbarRow').hidden = false;
    $('#scrollbar').onchange = e => {
      prefs.scrollbar = e.target.value;
      saveLocal('settings',prefs);
      soon();
    };
    $('#reset').addEventListener('click',soon);
  }

  // The legacy core command controls browsing and downloads only.
  (function installNetworkControls() {
    const menu = $('#menuStatus');
    const toggle = $('#pauseBrowsing');
    const resume = $('#reconnect');
    const panelNote = $('#networkP .note');
    const baseSetVpn = setVpn;
    let lastSent;

    $('.winbuttons').setAttribute('aria-label', 'Window controls');
    $('#menuP .about').hidden = true;
    $('meta[name="description"]').content = 'Prism browser';

    setVpn = function (enabled) {
      // The 'net' reply also calls setVpn to refresh DNS status. Repainting
      // must not close pages, cancel downloads or re-add history entries.
      if (enabled !== lastSent) {
        lastSent = enabled;
        if (!enabled) {
          for (const t of tabs) {
            views.release(t.id);
            const n = live.get(t.id);
            if (n) Object.assign(n, { loading: false, back: false, fwd: false });
          }
        }
        if (vpn !== enabled) baseSetVpn(enabled);
        send({ cmd: 'vpn', on: enabled });
      }
      menu.textContent = $('#networkState').textContent = enabled ? 'Online' : 'Paused';
      // A settings acknowledgement is not proof of an encrypted DNS lookup.
      $('#dnsV').textContent = enabled ? (systemDns ? 'Windows DNS' : doh ? 'DoH configured' : 'Unconfirmed') : 'Browsing paused';
      toggle.textContent = enabled ? 'Pause browsing' : 'Resume browsing';
      panelNote.textContent = enabled
        ? 'Pausing closes pages and cancels downloads.'
        : 'Tabs reload when opened. Downloads stay canceled.';
      soon();
    };
    toggle.onclick = () => setVpn(!vpn);
    resume.onclick = () => {
      if (vpn) return;
      closePops();
      setVpn(true); // The next sync requests missing pages once, on demand.
    };
  })();

  // Installed extensions live in a different session from the trusted shell.
  let onExtensions = () => {};
  if (window.prismHost) {
    const puzzle = '<svg class="ui" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M5 5h4a3 3 0 1 1 6 0h4v5a3 3 0 1 1 0 6v4h-5a3 3 0 1 0-6 0H4v-5a3 3 0 0 0 0-6V6Z"/></svg>';
    $('#menuBtn').insertAdjacentHTML('beforebegin',
      '<button class="tool" id="extensionsBtn" aria-haspopup="dialog" aria-controls="extensionsP" aria-expanded="false" aria-label="Extensions" data-tip="Extensions">' + puzzle + '</button>');
    $('#menuP .about').insertAdjacentHTML('beforebegin','<button data-panel="extensionsP">' + puzzle + 'Extensions</button>');
    $('#menuP').insertAdjacentHTML('afterend',
      '<section class="pop" hidden id="extensionsP" tabindex="-1" role="dialog" aria-labelledby="extensionsTitle">' +
        '<header><h2 id="extensionsTitle">' + puzzle + 'Extensions</h2>' +
        '<button class="btn" id="openStore" aria-label="Open Chrome Web Store" data-tip="Chrome Web Store">Store' +
          '<svg class="ui" aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 15 15 5M6 5h9v9"/></svg></button></header>' +
        '<div class="addonInstall">' +
        '<input id="extensionInput" type="text" spellcheck="false" autocomplete="off" maxlength="8192" placeholder="Store link or extension ID" aria-label="Store link or extension ID">' +
        '<button class="btn" id="extensionInstall" aria-label="Download and review extension" aria-describedby="addonNotice" disabled>Review</button></div>' +
        '<p class="note" id="addonNotice">Google sees your IP and extension request. Extensions can change pages.</p>' +
        '<p class="addonStatus" role="status" id="extensionStatus"></p>' +
        '<div id="extensionRows" aria-label="Installed extensions"></div>' +
        '<details class="panelInfo"><summary>How it works</summary>' +
          '<p>Pick a Store item, then reopen Extensions. Prism checks the signature and scans offline before installing.</p>' +
          '<p>Reinstall to update. Some Chrome features are unavailable.</p></details>' +
      '</section>');
    const style = document.createElement('style');
    style.textContent =
      '#extensionsP{width:min(408px,calc(100% - 20px))} #extensionsP h2{margin:0}' +
      '#extensionsP header,.addonInstall{display:flex;align-items:center;justify-content:space-between;gap:8px}' +
      '#openStore{min-height:31px;padding:0 10px;font-size:14px}#openStore .ui{width:14px}' +
      '.addonInstall{margin-top:16px}.addonInstall .btn{min-height:38px;padding-inline:12px}' +
      '#extensionInstall:enabled{color:#d7eaff;background:#81b8fb24}#extensionInstall:hover:enabled{background:#81b8fb40}' +
      '#extensionsP:has(#extensionInput:placeholder-shown) #addonNotice,#extensionStatus:empty{display:none}' +
      '#extensionRows{margin-top:10px}#extensionRows[data-empty]{font-size:14px;color:var(--mute);padding:10px 0 18px}' +
      '.panelInfo{border-top:1px solid var(--line);font-size:14px;color:var(--mute);padding-top:12px}' +
      '.panelInfo summary{cursor:pointer;width:fit-content}.panelInfo summary:hover{color:var(--ink)}' +
      '.panelInfo[open] p{margin:10px 0 0}.panelInfo[open] summary{color:var(--ink)}' +
      '.addonRow{display:flex;align-items:center;gap:8px;flex-wrap:wrap;border-top:1px solid var(--line);padding:11px 0}' +
      '.addonRow span{flex:1;min-width:100px;overflow-wrap:anywhere}' +
      '.addonRow small{display:block;color:var(--mute);margin-top:4px;overflow-wrap:anywhere}' +
      '.addonRow .btn{font-size:14px;min-height:32px;padding:0 10px}' +
      '#extensionsP .note{margin:9px 0;font-size:14px;line-height:1.42}' +
      '#extensionsP .addonStatus{font-size:14px;color:var(--ink);margin:10px 0}' +
      '#extensionInput{min-width:0;flex:1;height:38px;color:var(--ink);background:#02040955;corner-shape:squircle;' +
      'border-radius:15px;border:1px solid var(--line);padding:0 11px;font:inherit;font-size:14px}' +
      '#extensionInput:focus{border-color:#86b9ec99}#extensionInput::placeholder{color:var(--mute)}' +
      '@media(max-width:760px){#extensionsBtn{display:none}}';
    document.head.append(style);
    const button = (label,fn,disabled) => {
      const node = document.createElement('button');
      node.className = 'btn';
      node.textContent = label;
      node.disabled = disabled;
      node.onclick = fn;
      return node;
    };
    const external = url => {
      if (!vpn) return toast('Resume browsing first.');
      newTab();
      go('web',url);
    };
    $('#openStore').onclick = () => external('https://chromewebstore.google.com/');
    const input = $('#extensionInput');
    let installing = false;
    input.oninput = () => { $('#extensionInstall').disabled = installing || !input.value.trim(); };
    $('#extensionInstall').onclick = () => {
      if (!installing && input.value.trim()) send({cmd:'extensions',action:'install',input:input.value.trim()});
    };
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('#extensionInstall').click(); } };
    function drawExtensions(msg) {
      installing = !!msg.busy;
      input.disabled = installing;
      input.oninput();
      $('#extensionStatus').textContent = msg.message || '';
      const list = $('#extensionRows');
      list.toggleAttribute('data-empty',!msg.items.length);
      list.textContent = msg.items.length ? '' : 'No extensions installed';
      for (const item of msg.items) {
        const row = document.createElement('div'), label = document.createElement('span');
        row.className = 'addonRow';
        label.textContent = item.name;
        const sub = document.createElement('small');
        sub.textContent = item.version + (item.enabled ? '' : ' (off)');
        label.append(sub);
        label.title = item.id;
        const act = action => () => send({cmd:'extensions',action,id:item.id});
        row.append(label);
        if (item.popup && item.enabled) row.append(button('Open',act('popup'),installing));
        row.append(button(item.enabled ? 'Disable' : 'Enable',act(item.enabled ? 'disable' : 'enable'),installing),
          button('Remove',act('remove'),installing));
        list.append(row);
      }
    }
    const originalPanel = togglePanel;
    togglePanel = function (id,source) {
      originalPanel(id,source);
      if (activePop?.hidden || !activePop) return;
      if (id === 'extensionsP') {
        const t = current(), url = live.get(t.id)?.url || t.q;
        if (t.s === 'web' && /^https:\/\/chromewebstore\.google\.com\/detail\//i.test(url)) input.value = url;
        input.oninput();
        send({cmd:'extensions',action:'list'});
      }
    };
    onExtensions = drawExtensions;
  }
  // Per-site blocking switch.
  $('#shSw').onclick = () => {
    const host = hostOf(current());
    if (!host) return;
    const off = !disabledHosts.has(host);
    if (off) disabledHosts.add(host); else disabledHosts.delete(host);
    send({ cmd: 'allow', host, allow: off });
    drawProtection();
  };

  // Window buttons control the real window.
  $('.winbuttons').onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    closePops();
    send({ cmd: 'window', action: b.dataset.window });
  };

  // Only a completed clean scan enables Reveal. All messages are plain text.
  const media = prismMediaUI(send);
  // Downloads go to a folder picked for this session, or to Downloads.
  if (window.prismHost) {
    $('#dlP h2').insertAdjacentHTML('afterend',
      '<div class="switchRow"><span id="folderName">Save to Downloads</span>' +
      '<span><button type="button" class="btn" id="pickFolder">Change</button> ' +
      '<button type="button" class="btn" id="resetFolder" hidden>Use Downloads</button></span></div>');
    $('#pickFolder').onclick = () => send({cmd:'download_folder', action:'pick'});
    $('#resetFolder').onclick = () => send({cmd:'download_folder', action:'reset'});
  }
  function showFolder(path) {
    const name = typeof path === 'string' && path ? path.split('\\').filter(Boolean).pop() : '';
    $('#folderName').textContent = name ? 'Save to ' + name : 'Save to Downloads';
    $('#folderName').title = name ? path : '';
    $('#resetFolder').hidden = !name;
  }
  let scannerShown = false;
  function showScanner(msg) {
    if (!window.prismHost) return;
    if (!scannerShown) {
      scannerShown = true;
      $('#dlP').insertAdjacentHTML('beforeend',
        '<div><p class="note" role="status" id="scanStatus"></p>' +
        '<div class="actions"><button type="button" class="btn" id="updateAV" aria-describedby="scanSource">Update virus definitions</button></div>' +
        '<p class="note" id="scanSource">ClamAV sees your IP on update. Files stay local.</p></div>');
      $('#updateAV').onclick = () => {
        const button = $('#updateAV');
        if (button.disabled) return;
        if (!vpn) return toast('Resume browsing before updating virus definitions.');
        button.disabled = true;
        button.textContent = 'Updating definitions…';
        send({cmd:'refresh_av'});
      };
    }
    const button = $('#updateAV');
    button.textContent = 'Update virus definitions';
    button.disabled = !msg.verified;
    const stale = !msg.time || Date.now() - msg.time > 14 * 86400000;
    const label = $('#scanStatus');
    label.textContent = !msg.verified ? 'Scanner verification failed. Downloads will be held.'
      : (msg.result === 'failed' ? 'Update interrupted. ' : '') +
        (stale ? 'Update ClamAV definitions to release new downloads.'
          : '');
    // Nothing to say while the scanner is healthy and up to date.
    label.hidden = !label.textContent;
  }
  $('#shieldP h2').insertAdjacentHTML('afterend',
    '<p class="note" role="status" id="filterStatus" data-warning="true">Loading protection lists…</p>');
  if (window.prismHost) {
    $('#siteSwitch span').textContent = 'Block ads and trackers on this site';
    $('#shSw').setAttribute('aria-label', 'Block ads and trackers on this site');
    $('#shieldP h2').insertAdjacentHTML('afterend',
      '<div id="soundCloudChecks" hidden><p id="checkReason" class="note" role="status" hidden>SoundCloud verification was blocked.</p><div class="actions">' +
      '<button type="button" class="btn" id="retrySoundCloud" aria-describedby="checkInfo">Retry SoundCloud sign-in</button></div>' +
      '<p class="note" id="checkInfo">Reloads this tab without cached files. SoundCloud\'s bot check (DataDome) stays allowed and can collect device information.</p></div>');
    $('#retrySoundCloud').onclick=()=>{
      if (!soundCloudTab()) return;
      const tab=current().id;
      closePops();
      send({cmd:'soundcloud_checks',tab});
    };
    $('#shieldP').insertAdjacentHTML('beforeend',
      '<details class="panelInfo"><summary>Protection details</summary>' +
      '<p>Background audio can play. Other background blocks don’t count as trackers.</p>' +
      '<p id="listSources">Updates share your IP with easylist.to, ublockorigin.github.io and malware-filter.gitlab.io.</p></details>' +
      '<div class="actions"><button type="button" class="btn" id="updateLists" aria-describedby="listSources">Update protection lists</button></div>');
    $('#shieldP').insertAdjacentHTML('beforeend',
      '<p class="note" id="sitePerms" role="status" hidden></p>' +
      '<div class="actions"><button type="button" class="btn" id="resetPerms" hidden>Reset permissions</button>' +
      '<button type="button" class="btn" id="forgetSite">Forget this site</button></div>');
    $('#forgetSite').onclick = () => {
      const t = current();
      if (t.s !== 'web') return;
      closePops();
      send({cmd:'forget', tab:t.id});
    };
    $('#resetPerms').onclick = () => {
      const t = current();
      if (t.s === 'web') send({cmd:'reset_permissions', tab:t.id});
    };
    $('#updateLists').onclick = () => {
      if (!vpn) return toast('Resume browsing before updating lists.');
      const button = $('#updateLists');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = 'Updating lists…';
      send({cmd:'refresh_lists'});
    };
  }
  $('#clearHistory').textContent = 'Clear session list';
  $('#historyP .note').textContent = 'Clearing history keeps cookies and saved tabs.';
  downloads.length = 0;
  const renderDownloads = drawDownloads;
  drawDownloads = function () {
    renderDownloads();
    $$('#dlList .download').forEach((row, i) => {
      const d = downloads[i];
      const label = row.querySelector('small');
      if (['unscanned', 'missing', 'threat'].includes(d.status)) {
        const status = {unscanned:'Unscanned', missing:'File unavailable', threat:'Threat detected'}[d.status];
        label.textContent = status + (d.held ? ' (in Prism - Held files)' : '');
        row.querySelector('button')?.remove();
      } else if (d.status === 'downloading' || d.status === 'converting') {
        label.textContent = d.status === 'converting' ? 'Making a Windows MP4…'
          : d.media ? 'Downloading video…' : 'Downloading ' + d.p + '%';
        if (d.media) {
          row.querySelector('.meter')?.remove();
          label.className = 'clipStatus';
          const button = document.createElement('button');
          button.className = 'btn';
          button.textContent = 'Cancel';
          button.onclick = () => send({ cmd: 'cancel_video', id: d.id });
          row.append(button);
        }
      } else if (d.status === 'clean') {
        label.textContent = 'No threats found (' + d.size + ')';
        const b = row.querySelector('button');
        if (b) b.textContent = 'Show';
      }
    });
  };
  drawDownloads();
  const byId = new Map();
  $('#dlList').onclick = e => {
    const b = e.target.closest('[data-file]');
    if (b) send({ cmd: 'open_download', id: downloads[+b.dataset.file].id });
  };

  // Find in page (Ctrl+F). The address bar turns into the search field, so
  // the window gets no extra bar. Enter goes to the next match, Shift+Enter
  // to the previous one, Escape closes.
  const find = {on:false, tab:0, text:''};
  $('#star').insertAdjacentHTML('beforebegin',
    '<span id="findN" role="status" hidden style="flex:none;padding-inline:10px;opacity:.62;white-space:nowrap"></span>');
  function findRun(next, forward = true) {
    if (find.text) return send({cmd:'find', tab:find.tab, text:find.text, forward, next});
    $('#findN').textContent = '';
    send({cmd:'find_stop', tab:find.tab});
  }
  function findStart() {
    const t = current(), field = $('#omni');
    if (t.s !== 'web' || !vpn) return;
    if (!find.on) {
      find.on = true;
      find.tab = t.id;
      field.placeholder = 'Find on this page';
      field.setAttribute('aria-label', 'Find on this page');
      $('#star').hidden = true;
      $('#findN').hidden = false;
      $('#findN').textContent = '';
    }
    field.value = find.text;
    field.focus();
    field.select();
    if (find.text) findRun(false);
  }
  function findEnd(keep) {
    if (!find.on) return;
    find.on = false;
    send({cmd:'find_stop', tab:find.tab, keep});
    const field = $('#omni');
    field.placeholder = 'Search or enter an address';
    field.setAttribute('aria-label', 'Address and search');
    $('#star').hidden = false;
    $('#findN').hidden = true;
    field.value = current().address ?? info(current()).u;
  }
  // These run before the address bar's own handlers and keep typed search
  // text from being treated as an address.
  $('#omniF').addEventListener('input', e => {
    if (!find.on) return;
    e.stopImmediatePropagation();
    find.text = $('#omni').value.slice(0, 256);
    findRun(false);
  }, true);
  $('#omniF').addEventListener('submit', e => {
    if (!find.on) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
  $('#omniF').addEventListener('keydown', e => {
    if (!find.on || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (e.key === 'Enter') return findRun(true, !e.shiftKey);
    findEnd(false);
    $('#omni').blur();
  }, true);
  $('#omniF').addEventListener('blur', e => {
    if (!find.on || e.target !== $('#omni')) return;
    e.stopImmediatePropagation();
    findEnd(true);
  }, true);

  window.__prism = {
    on(msg) {
      // Service worker blocks have no tab. Ignore delayed callbacks from
      // every view that has already been released, including after resume.
      if (msg.tab !== undefined && !(msg.evt === 'blocked' && msg.tab === 0)) {
        const id = views.owner(msg.tab);
        if (id === undefined) return;
        msg = { ...msg, tab: id };
      }
      if (msg.evt === 'playerBounds') {
        const plate = $('#playerGlass');
        const count = msg.rect?.icons || 0;
        plate.toggleAttribute('data-icons',count>0);
        // Empty backing plates let the wallpaper refract through the
        // controls. Track names and artwork stay inside the local player.
        if (plate.childElementCount!==count) {
          plate.replaceChildren(...Array.from({length:count},()=>document.createElement('i')));
        }
        if (msg.rect) {
          const {x,y,width,height} = msg.rect;
          Object.assign(plate.style,{left:x+'px',top:y+'px',width:width+'px',height:height+'px'});
          wallpaper.checkContrast();
        }
        plate.hidden = !msg.rect;
      } else if (msg.evt === 'selectSource') {
        if (tabs.some(t=>t.id===msg.tab && t.s==='web')) selectTab(msg.tab);
      } else if (msg.evt === 'extensions') {
        onExtensions(msg);
      } else if (msg.evt === 'fullscreen') {
        pageFull = msg.on === true;
        if (pageFull && activePop) closePops();
        displayFullButton();
      } else if (msg.evt === 'state') {
        const t = tabs.find(x => x.id === msg.tab && x.s === 'web');
        if (!t) return;
        const n = state(msg.tab);
        const newVisit = !msg.loading && (n.loading || msg.url !== n.url);
        if (msg.loading || msg.url !== n.url) views.cancel(t.id);
        Object.assign(n, { url: msg.url, title: msg.title, loading: msg.loading, back: msg.back, fwd: msg.fwd });
        if (t.s === 'web' && msg.url && /^https?:/.test(msg.url)) t.q = msg.url;
        if (msg.loading) pending.set(t.id, 0);
        else {
          pending.delete(t.id);
          // A title change must not restore a just-cleared history entry.
          if (newVisit && msg.url) remember(t);
        }
        drawTabs();
        if (t.id === cur) { drawNav(); document.title = info(t).t + ' - Prism' }
      } else if (msg.evt === 'nav') {
        media.navigate(msg.tab);
        // A new page started inside the tab: reset its counters.
        views.cancel(msg.tab);
        state(msg.tab).blocked = [0, 0, 0];
        state(msg.tab).checkBlocked = false;
        if (msg.tab === cur) drawProtection();
      } else if (msg.evt === 'blocked') {
        // A canceled request has one winning filter category. Retries are
        // distinct attempts. Tab 0 is reserved for background workers.
        if (!Number.isInteger(msg.kind) || msg.kind < 0 || msg.kind >= sessionBlocked.length ||
            !Number.isInteger(msg.tab) || msg.tab < 0) return;
        if (msg.tab) state(msg.tab).blocked[msg.kind]++;
        sessionBlocked[msg.kind]++;
        if (msg.tab === cur || current().s === 'newtab') refreshShield();
        if (msg.kind === 2 && msg.page) toast('Blocked a dangerous site');
      } else if (msg.evt === 'popup') {
        snapshot();
        const t = makeTab('web', msg.url);
        // A link from a private tab opens privately too.
        if (msg.private === true) t.private = true;
        tabs.push(t);
        if (msg.foreground === false) { drawTabs(); return }
        cur = t.id;
        load(t);
      } else if (msg.evt === 'sleepSafe') {
        const t = tabs.find(x => x.id === msg.tab);
        if (!media.presenting(msg.tab) && views.accept(t, live.get(msg.tab), conditions(), msg)) {
          pending.delete(t.id);
          drawTabs();
        }
      } else if (msg.evt === 'soundCloudRetry') {
        if (!window.prismHost || msg.tab!==cur || !soundCloudTab() || pageFull || $('#edit').open) return;
        state(cur).checkBlocked = true;
        drawProtection();
        if (!activePop) togglePanel('shieldP',$('#shieldBtn'));
      } else if (msg.evt === 'soundCloudBusy') {
        toast('Wait for SoundCloud to finish loading, then retry sign-in.');
      } else if (msg.evt === 'found') {
        if (find.on && msg.tab === find.tab) {
          $('#findN').textContent = msg.of ? msg.at + ' of ' + msg.of : 'No matches';
        }
      } else if (msg.evt === 'folder') {
        showFolder(msg.path);
        toast(msg.path ? 'Downloads now go to ' + msg.path.split('\\').filter(Boolean).pop() : 'Saving to Downloads again');
      } else if (msg.evt === 'site') {
        if (msg.tab === current().id) drawSite(msg.permissions);
      } else if (msg.evt === 'note') {
        toast(String(msg.message || '').slice(0, 160));
      } else if (msg.evt === 'videoNote') {
        media.note(msg.message);
      } else if (msg.evt === 'media') {
        media.result(msg);
      } else if (msg.evt === 'preview') {
        media.previewResult(msg);
      } else if (msg.evt === 'mediaError') {
        if (msg.tab === cur) media.note(msg.reason);
      } else if (msg.evt === 'scanner') {
        showScanner(msg);
      } else if (msg.evt === 'listRefresh') {
        const button = $('#updateLists');
        if (button) {
          button.disabled = false;
          button.textContent = 'Update protection lists';
          toast(msg.canceled ? 'List update canceled.' :
            msg.received + ' of ' + msg.total + ' lists downloaded. Check protection for active rules.');
        }
      } else if (msg.evt === 'filters') {
        const status = $('#filterStatus');
        const ready = msg.total > 0 && msg.loaded === msg.total && msg.fresh === msg.total && msg.rules > 0;
        status.dataset.warning = String(!ready);
        status.textContent = msg.loaded === 0 || !msg.rules ? 'No cached lists. Update protection lists for full filtering.'
          : msg.loaded + ' of ' + msg.total + ' lists loaded, ' + msg.fresh + ' up to date' +
            (ready ? '' : '. Protection may be limited.');
      } else if (msg.evt === 'download') {
        views.cancelAll();
        if (msg.state === 'failed') {
          const old = byId.get(msg.id);
          if (old) downloads.splice(downloads.indexOf(old), 1);
          byId.delete(msg.id);
          drawDownloads();
          if (msg.reason) media.note(msg.reason);
          else toast('Download stopped: ' + msg.name);
          return;
        }
        let item = byId.get(msg.id);
        if (!item) {
          item = { id: msg.id, name: msg.name, size: '', p: 0, bad: false };
          byId.set(msg.id, item);
          downloads.unshift(item);
        }
        item.name = msg.name;
        item.status = msg.state;
          if (msg.media) { item.media = true; media.note(msg.state === 'converting' ? 'Making a Windows MP4…' : 'Downloading video…') }
        item.held = !!msg.held;
        item.size = msg.size || item.size;
        item.p = ['clean', 'threat', 'unscanned', 'missing'].includes(msg.state) ? 100 : Math.min(99, msg.percent || 0);
        item.bad = item.p === 100 && msg.state !== 'clean';
        drawDownloads();
        if (item.p === 100) {
          media.note({ clean: 'Saved. No threats found.', threat: 'Threat detected. Check Downloads.',
            missing: 'The file is no longer available.', unscanned: 'Scan inconclusive. Check Downloads.' }[msg.state]);
        }
      } else if (msg.evt === 'net') {
        systemDns = !!msg.systemDns;
        doh = !!msg.doh;
        setVpn(vpn);
        if (/^http:\/\/127\.0\.0\.1:\d+\/prism-benchmark$/.test(msg.benchmark)) {
          tabs = [makeTab('web', msg.benchmark)];
          cur = tabs[0].id;
          load(current());
        }
      } else if (msg.evt === 'tabClosed') {
        // A page closed its own native view. Retire that handle before
        // drawing the next tab so a delayed 'missing' cannot reopen it.
        views.release(msg.tab);
        if (tabs.some(t => t.id === msg.tab && t.s === 'web')) closeTab(msg.tab);
      } else if (msg.evt === 'missing') {
        // Rust has no page for this tab (after a pause, or a reopened tab).
        const t = tabs.find(x => x.id === msg.tab);
        if (t && t.id === cur && t.s === 'web' && vpn && !pending.has(t.id)) load(t);
      } else if (msg.evt === 'shortcut') {
        if ($('#edit').open) return;
        if (msg.action === 'play_tiktok') {
          if (!$('#playTikTok').hidden) $('#playTikTok').click();
          return;
        }
        closePops();
        switch (msg.action) {
          case 'new_tab': newTab(); break;
          case 'close_tab': closeTab(cur); break;
          case 'restore_tab': restoreTab(); break;
          case 'next_tab':
          case 'previous_tab': {
            const index = tabs.findIndex(t => t.id === cur);
            const step = msg.action === 'next_tab' ? 1 : -1;
            if (tabs.length > 1) selectTab(tabs[(index + step + tabs.length) % tabs.length].id);
            break;
          }
          case 'find': findStart(); break;
          case 'private_tab': newPrivateTab(); break;
          case 'focus_address': {
            findEnd(false);
            const field = current().s === 'newtab' ? $('#q') : $('#omni');
            field?.focus();
            field?.select();
            break;
          }
        }
      }
    },
  };

  if (window.prismHost) window.prismHost.listen(message => window.__prism.on(message));

  // Sample-data notes and demo buttons don't belong in the real browser.
  for (const n of $$('#dlP > .note')) n.hidden = true;
  for (const id of ['#dlTest', '#dlBad']) if ($(id)) $(id).hidden = true;

  if (restore) {
    for (const url of sessionURLs(getLocal('openTabs', []))) tabs.push(makeTab('web', url));
    drawTabs();
  }
  drawProtection();
  drawMemory();
  scheduleCheck();
  setVpn(vpn);
  send({ cmd: 'ready' });
  soon();
})();
