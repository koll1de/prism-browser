'use strict';
const { webURL, webPreferences, pdfViewer } = require('./policy.cjs');
const {popupManager} = require('./popups.cjs');
const {soundCloudPage} = require('./privacy.cjs');
const {soundCloudPageControls} = require('./soundcloud-page.cjs');
const {playback} = require('./playback.cjs');
const {createPlayer} = require('./player-window.cjs');
const {pageStyle} = require('./page-style.cjs');
const {tiktokSync} = require('./tiktok-sync.cjs');
const {tiktokRescue} = require('./tiktok-rescue.cjs');
const {installVideoMenu} = require('./video-menu.cjs');

// Keep the shell's fixed exit control outside the native site's input area.
// The shell uses the same height in CSS pixels at the default zoom.
const FULL_BAR_HEIGHT = 36;

// Run top-level probes in a separate world, on demand, and discard their
// results after navigation. Frame-specific menu commands live in video-menu.
async function evaluate(wc, code) {
  let timer;
  try {
    return await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1400); }),
    ]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function createViews({ win, BrowserWindow, WebContentsView, session, playerSession, videoMenu, soundCloud, send, emit, online, benchmark, probes,
    pageMenu = null, external = null, leave = null, insecure = null,
    privateSession = null }) {
  const tabs = new Map(), byContents = new Map();
  let selected = 0, visible = false, modal = false, rect;
  const allowed = value => webURL(value, benchmark);
  const live = t => t && tabs.get(t.tab) === t && !t.wc.isDestroyed();
  const active = t => live(t) && visible && selected === t.tab && online() && !modal;
  let full = null;
  let layout = {};
  const player = playerSession && createPlayer({win,WebContentsView,session:playerSession,
    evaluate,emit,online,key:browserKey});
  const popups = popupManager({BrowserWindow,win,session,active,emit,benchmark,leaveFull});
  function leaveFull(nativeExit = false) {
    if (!full) return;
    const was = full;
    full = null;
    if (live(was) && was.htmlFull) {
      was.htmlFull = false;
      was.wc.executeJavaScript('document.fullscreenElement && document.exitFullscreen().catch(()=>{})', true)
        .catch(() => {});
    }
    if (!win.isDestroyed()) {
      if (!nativeExit) win.setFullScreen(false);
      place();
    }
    emit({evt:'fullscreen',on:false});
  }
  function enterFull(t) {
    if (full === t || !active(t) || !rect || !rect.w || !rect.h) return;
    full = t;
    // A page's own fullscreen request may already have resized the window.
    if (!win.isFullScreen()) win.setFullScreen(true);
    place();
    t.wc.focus();
    emit({evt:'fullscreen',on:true});
  }
  function toggleFull() {
    if (full) return leaveFull();
    if (win.isFullScreen()) return;
    enterFull(tabs.get(selected));
  }
  function fullKey(event,input) {
    if (input.type !== 'keyDown' || input.isComposing || input.alt || input.meta || input.control || input.shift) return false;
    if (input.key === 'F11' || (input.key === 'Escape' && full)) {
      event.preventDefault();
      if (!input.isAutoRepeat) toggleFull();
      return true;
    }
    return false;
  }
  // The shell (including Home), the player and each site are different
  // webContents. Route tab commands through the same handler in all three.
  function browserKey(event,input) {
    if (fullKey(event,input)) return true;
    if (modal || input.type!=='keyDown' || !input.control ||
        input.alt || input.isComposing || input.meta) return false;
    const key = input.key.toLowerCase();
    const shifted = input.shift && key === 'n' && privateSession ? 'private_tab' : null;
    const action = shifted || (key === 'tab' ? (input.shift ? 'previous_tab' : 'next_tab') :
      input.shift ? (key === 't' ? 'restore_tab' : null) :
      ({t:'new_tab',w:'close_tab',l:'focus_address',f:'find'})[key]);
    if (!action) return false;
    event.preventDefault();
    if (input.isAutoRepeat && key !== 'tab') return true;
    leaveFull();
    win.webContents.focus();
    emit({evt:'shortcut',action});
    return true;
  }
  win.webContents.on?.('before-input-event',browserKey);
  win.on?.('resize',() => {if (full) place();});
  win.on?.('move',()=>{if (tabs.get(selected)?.protectedAudio) place();});
  // The back and forward buttons on a mouse or keyboard.
  win.on?.('app-command',(_event,cmd)=>{
    const t=tabs.get(selected);
    if (!active(t) || !['browser-backward','browser-forward'].includes(cmd)) return;
    navigate(t,cmd==='browser-backward'?'back':'forward');
  });
  win.on?.('leave-full-screen',() => leaveFull(true));
  win.on?.('blur',() => {for (const t of tabs.values()) popups.clear(t);});
  function place() {
    const bounds = win.getContentBounds();
    for (const t of tabs.values()) {
      if (!live(t)) continue;
      const show = t.tab === selected && visible && online() && rect;
      // In fullscreen only a resize changes the site's viewport. The normal
      // shell rect may change or collapse while the tabs and toolbar are hidden.
      const screen = full === t;
      const x = screen ? 0 : Math.max(0, rect?.x || 0);
      const y = screen ? FULL_BAR_HEIGHT : Math.max(0, rect?.y || 0);
      const width = screen ? bounds.width : Math.min(bounds.width - x, rect?.w || 0);
      const height = screen ? bounds.height - y : Math.min(bounds.height - y, rect?.h || 0);
      const shown = !!show && width > 0 && height > 0;
      if (!shown || modal) t.cloud?.cancel();
      t.protectedAudio?.place(shown && !screen && !modal && !layout.panel ? {x,y,width,height} : null);
      t.playback.select(shown);
      if (shown) {
        t.style(screen,layout.scrollbar);
        t.view.setBounds({ x, y, width, height });
        t.view.setVisible(true);
        // The shell can send load before the next layout sync. Wait until
        // this view owns the foreground before Chromium starts networking.
        if (t.pendingURL) {
          const target = t.pendingURL;
          t.pendingURL = null;
          t.wc.loadURL(target).catch(() => state(t));
        }
      } else {
        t.menu?.cancel();
        t.view.setVisible(false);
      }
    }
    player?.place({...layout,rect,blocked:!!full || modal || layout.panel || !online()});
  }

  function state(t) {
    if (!live(t)) return;
    const {wc, tab} = t, h = wc.navigationHistory;
    emit({evt:'state', tab, url: t.url, title: wc.getTitle().slice(0, 512),
      loading: wc.isLoadingMainFrame(), back: h.canGoBack(), fwd: h.canGoForward()});
  }
  function documentChanged(t, url) {
    t.epoch++;
    t.url = allowed(url) || '';
    send({cmd:'document', tab:t.tab, url:t.url});
  }
  function remove(t, closedByPage = false) {
    if (!t || !tabs.delete(t.tab)) return;
    t.cloud?.stop();
    t.menu?.cancel();
    player?.forget(t);
    if (full === t) leaveFull();
    popups.revoke(t);
    byContents.delete(t.id);
    send({cmd:'document', tab:t.tab, url:''});
    if (!win.isDestroyed()) win.contentView.removeChildView(t.view);
    if (!t.wc.isDestroyed()) t.wc.close({waitForBeforeUnload:false});
    if (closedByPage) emit({evt:'tabClosed', tab:t.tab});
  }
  // A private tab uses an in-memory session. Its cookies, storage and cache
  // never reach the disk and are wiped when the last private tab closes.
  function create(tab, url, isPrivate = false) {
    const own = isPrivate && privateSession ? privateSession : session;
    // Inspect is available only for the sandboxed site, never the trusted
    // shell, Home player, extensions or sign-in windows.
    // Sites may show their own alert/confirm dialogs (e.g. "Leave page?").
    // plugins: Chromium's PDF viewer, so a PDF link shows the PDF in the tab.
    const view = new WebContentsView({webPreferences: {...webPreferences, session:own,devTools:!!videoMenu,
      disableDialogs:false, plugins:true}});
    const wc = view.webContents;
    const t = {tab, view, wc, id: wc.id, epoch:0, generation:0, url, idleAllowed:true, ok:false, playback:playback(wc),
      private:own !== session};
    t.style = pageStyle(view);
    tabs.set(tab, t);
    byContents.set(wc.id, t);
    view.setVisible(false);
    win.contentView.addChildView(view,0);
    const wake=player?.watch(t);
    if (soundCloud && !benchmark) t.cloud=soundCloudPageControls({tab:t,output:soundCloud,
      active:()=>active(t),evaluate,place,player,wake});
    // Resuming with the OS picture-in-picture controls can happen after
    // the browser silenced a paused tab. Verify the floating picture in
    // the isolated world. A hidden page starting other media gets no grant.
    let pictureCheck=0;
    wc.on('media-paused',()=>{ pictureCheck++; });
    wc.on('media-started-playing',async()=>{
      if (!live(t) || active(t) || !online() || t.playback.playing) return;
      const {epoch}=t, check=++pictureCheck;
      const floating=await evaluate(wc,
        '(()=>{const v=document.pictureInPictureElement;return !!v && ' +
        '(v instanceof HTMLVideoElement ? !v.paused&&!v.ended : ' +
        'globalThis.__prismPicture?.current?.host===v && !globalThis.__prismPicture.current.video.paused)})()');
      if (floating===true && check===pictureCheck && live(t) && t.epoch===epoch &&
          online() && !active(t) && !t.playback.playing) t.playback.resume();
    });
    const openTab = (url, foreground = true) => {
      if (!active(t) || !allowed(url)) return;
      if (foreground) leaveFull();
      emit({evt:'popup',url,foreground,...(t.private ? {private:true} : {})});
    };
    if (videoMenu) t.menu=installVideoMenu({...videoMenu,wc,win,view,active:()=>active(t) && !t.pendingURL,
      open:url => openTab(url),
      pageMenu:params => pageMenu?.({t,wc,win,view,params,openTab,navigate:cmd => navigate(t,cmd)})});
    // A site's own fullscreen button (YouTube, Twitch, players) fills the
    // window the same way as Prism's fullscreen control.
    wc.on('enter-html-full-screen', () => {
      t.htmlFull = true;
      enterFull(t);
    });
    wc.on('leave-html-full-screen', () => {
      t.htmlFull = false;
      if (full === t) leaveFull();
    });
    function syncPicture() {
      if (!benchmark && live(t) && /^https:\/\/(?:(?:www|m)\.)?tiktok\.com\//i.test(t.url)) {
        void evaluate(wc,tiktokSync);
        void evaluate(wc,tiktokRescue);
      }
    }
    wc.on('dom-ready',syncPicture);
    wc.on('will-attach-webview', event => event.preventDefault());
    function guard(event, legacyURL) {
      const url = event.url ?? legacyURL;
      if (!online()) return event.preventDefault();
      if (event.isMainFrame !== false && external?.(url, t)) return event.preventDefault();
      if (event.isMainFrame === false && !benchmark && typeof url === 'string' &&
          (/^(about:(blank|srcdoc)$|blob:https?:\/\/|data:)/i.test(url) || pdfViewer(url))) return;
      if (!allowed(url)) event.preventDefault();
    }
    wc.on('will-frame-navigate', guard);
    wc.on('will-redirect', guard);
    wc.setWindowOpenHandler(details => popups.open(t,details));
    wc.on('did-start-navigation', (event, url, inPage, main) => {
      if (!live(t) || !(event.isMainFrame ?? main) || (event.isSameDocument ?? inPage)) return;
      insecure?.start(wc.id);
      t.cloud?.stop();
      popups.revoke(t);
      t.generation++;
      player?.forget(t);
      t.playback.reset();
      t.ok = false;
      documentChanged(t, event.url ?? url);
      emit({evt:'nav', tab});
      state(t);
    });
    wc.on('did-navigate', (_, url, code) => {
      if (!live(t)) return;
      t.ok = code === 200;
      documentChanged(t, url);
      state(t);
    });
    // The https:// attempt for an http:// address failed. Ask before the
    // unencrypted page opens.
    wc.on('did-fail-load', (_event, code, _text, _url, main) => {
      if (!main || code === -3 || !live(t) || !insecure) return;
      insecure.failed(wc.id).then(plain => {
        if (plain && live(t) && allowed(plain)) wc.loadURL(plain).catch(() => state(t));
      }).catch(() => {});
    });
    wc.on('found-in-page', (_event, result) => {
      if (live(t) && result?.finalUpdate) emit({evt:'found', tab, at:result.activeMatchOrdinal, of:result.matches});
    });
    wc.on('did-navigate-in-page', (_, url, main) => {
      if (!live(t) || !main || url === t.url) return;
      documentChanged(t, url);
      syncPicture();
      state(t);
    });
    // A canceled navigation can keep the previous document alive. Reconcile
    // the address and the shield's source with the page Chromium retained.
    wc.on('did-stop-loading', () => {
      if (!live(t)) return;
      const committed = allowed(wc.getURL());
      if (committed && committed !== t.url) documentChanged(t, committed);
      state(t);
    });
    for (const event of ['did-start-loading','page-title-updated']) {
      wc.on(event, () => state(t));
    }
    // A page with unsaved work asks before it is left. Without an answer
    // Chromium silently cancels the reload, the link or the new address.
    wc.on('will-prevent-unload', event => {
      if (leave?.(t)) event.preventDefault();
    });
    // Ctrl + mouse wheel zoom, like other browsers.
    wc.on('zoom-changed', (_event, direction) => zoom(t, direction === 'in' ? 1 : -1));
    wc.on('render-process-gone', () => remove(t, true));
    wc.on('destroyed', () => remove(t, true));
    // Keep the page visible next to a docked dialog. Only the shell should
    // receive input while an edit is in progress.
    wc.on('before-mouse-event', (event,mouse) => {
      if (modal || !active(t)) return event.preventDefault();
      t.cloud?.press(mouse).catch(()=>{});
      popups.gesture(t,mouse);
    });
    wc.on('before-input-event', (event, input) => {
      if (!active(t)) return event.preventDefault();
      if (browserKey(event,input)) return;
      t.cloud?.press(input).catch(()=>{});
      popups.gesture(t,input);
      t.idleAllowed = false;
      if (input.type !== 'keyDown' || input.isComposing || input.shift || input.meta) return;
      const k = input.key.toLowerCase();
      if (input.alt && !input.control && k === 'p') {
        event.preventDefault();
        if (full === t) leaveFull();
        emit({evt:'shortcut', action:'play_tiktok'});
      } else if (input.control && !input.alt && ['=','+','-','0'].includes(k)) {
        event.preventDefault();
        zoom(t, k === '0' ? 0 : k === '-' ? -1 : 1);
      } else if (input.control && !input.alt && k === 'p') {
        event.preventDefault();
        print(t);
      } else if (k === 'f5' || (input.control && !input.alt && k === 'r')) {
        event.preventDefault();
        wc.reload();
      } else if (input.alt && !input.control && ['arrowleft','arrowright'].includes(k)) {
        event.preventDefault();
        navigate(t, k === 'arrowleft' ? 'back' : 'forward');
      }
    });
    return t;
  }
  // Opens the Windows print dialog for the page.
  function print(t) {
    if (live(t)) t.wc.print({silent:false, printBackground:true}, () => {});
  }
  function zoom(t, step) {
    if (!live(t)) return;
    const level = step === 0 ? 0 : Math.max(-5, Math.min(5, t.wc.getZoomLevel() + step * 0.5));
    t.wc.setZoomLevel(level);
  }
  function navigate(t, cmd) {
    if (!live(t)) return;
    const h = t.wc.navigationHistory;
    if (cmd === 'stop') t.wc.stop();
    else if (cmd === 'reload') t.wc.reload();
    else if (cmd === 'print') print(t);
    else if (cmd === 'back' && h.canGoBack()) h.goBack();
    else if (cmd === 'forward' && h.canGoForward()) h.goForward();
  }
  async function probe(t, msg) {
    const {tab,id,cmd} = msg, {wc, url, epoch} = t;
    const current = () => live(t) && online() && t.epoch === epoch && wc.getURL() === url;
    if (cmd === 'probe_idle') {
      const eligible = () => current() && selected !== tab && t.ok && t.idleAllowed &&
        !t.protectedAudio && !t.playback.playing && !wc.isCurrentlyAudible() && !wc.isLoading() && wc.navigationHistory.length() === 1;
      const safe = eligible() && (await evaluate(wc, probes.idle)) === true && eligible();
      emit({evt:'sleepSafe', tab, attempt:id, safe});
      return;
    }
    if (!active(t)) return;
    send({cmd:'probe_media',tab,id});
    let value = current() && /^https:\/\/(?:(?:www|m)\.)?(?:youtube|tiktok)\.com\//i.test(url)
      ? await evaluate(wc, probes.media) : null;
    if (!active(t) || !current()) return;
    if (value && JSON.stringify(value).length > 8192) value = null;
    send({cmd:'probed', tab, id, url, value: value ?? null});
  }
  function handle(msg) {
    const {cmd, tab} = msg;
    if (cmd === 'sync') {
      const keep = new Set(msg.web);
      for (const t of tabs.values()) if (!keep.has(t.tab)) remove(t);
      selected = msg.cur;
      visible = msg.show && online();
      if (msg.modal && !modal) win.webContents.focus();
      modal = msg.modal;
      rect = msg.rect;
      layout = {home:msg.home === true && !selected && !visible,
        horizontal:msg.horizontal,panel:msg.panel,motion:msg.motion,scrollbar:msg.scrollbar,
        playerOpacity:msg.playerOpacity,playerLight:msg.playerLight};
      if (full && !active(full)) leaveFull();
      for (const t of tabs.values()) {
        // A locked page or a pending navigation must not restore a login.
        // A new address in the tab closes the windows the old page opened.
        if (t.pendingURL) popups.revoke(t);
        else if (t.tab !== selected) popups.clear(t);
      }
      send({cmd,cur:selected,show:visible,modal});
      if (visible && selected && !tabs.has(selected)) emit({evt:'missing',tab:selected});
      place();
      return;
    }
    if (!online()) return;
    if (cmd === 'load') {
      const url = allowed(msg.url);
      if (!url) return;
      const t = tabs.get(tab) || create(tab, url, msg.private === true);
      // A tab never changes between private and normal.
      if (t.private !== (msg.private === true && !!privateSession)) return;
      t.cloud?.stop();
      documentChanged(t, url);
      t.pendingURL = url;
      place();
      return;
    }
    const t = tabs.get(tab);
    if (!live(t)) return;
    if (cmd==='soundcloud_download') {
      if (!benchmark && active(t) && t.cloud) {
        void t.cloud.download().then(message=>{
          if (message && active(t)) emit({evt:'videoNote',message});
        });
      }
    } else if (cmd==='soundcloud_checks') {
      // The shield panel's "Retry SoundCloud sign-in" button.
      if (!benchmark && active(t) && !t.pendingURL && soundCloudPage(t.url)) t.wc.reloadIgnoringCache();
    } else if (cmd === 'find') {
      if (active(t) && !t.pendingURL) t.wc.findInPage(msg.text, {forward:msg.forward, findNext:msg.next});
    } else if (cmd === 'find_stop') {
      t.wc.stopFindInPage(msg.keep ? 'keepSelection' : 'clearSelection');
    } else if (cmd === 'probe_media' || cmd === 'probe_idle') {
      probe(t, msg).catch(() => {});
    } else if (['stop','back','forward'].includes(cmd)) navigate(t, cmd);
    else if (active(t) || cmd === 'stop_tiktok' || cmd === 'unpin_preview') send(msg);
  }

  function getSource(id) {
    const t = byContents.get(id);
    if (live(t) && visible && selected === t.tab && online())
      return {tab:t.tab, url:t.url, generation:t.generation};
  }
  return {
    handle, toggleFull, getSource,
    // The page a tab shows, for actions the shell asks about that tab.
    page(tab) {
      const t = tabs.get(tab);
      return live(t) && !t.pendingURL ? {url:t.url, private:t.private, reload:() => t.wc.reloadIgnoringCache()} : null;
    },
    requestSource(id) {
      const t = byContents.get(id);
      if (!live(t)) return popups.source(id);
      if (!online()) return;
      // Background tabs keep loading, playing and signing in like in any
      // other browser. Every request still passes the privacy and Rust lists.
      return {tab:t.tab, url:t.url, generation:t.generation, remember:t.playback.remember};
    },
    close() {
      visible = false;
      selected = 0;
      for (const t of tabs.values()) remove(t);
      player?.close();
    },
  };
}

module.exports = { createViews, evaluate };
