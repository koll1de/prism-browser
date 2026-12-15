'use strict';
const {webURL,webPreferences} = require('./policy.cjs');

// Sign-in, payment and share windows. Each one keeps the renderer, opener
// link and POST data Chromium created for it, so the result returns to the
// page that asked. The shell never sees a callback URL or a form body.
const MAX_POPUPS = 6;
const GESTURE_MS = 5000;

function secure(url) {
  const link = webURL(url);
  if (!link) return null;
  const u = new URL(link);
  return u.protocol === 'https:' || ['127.0.0.1','[::1]','localhost'].includes(u.hostname) ? link : null;
}

function popupManager({BrowserWindow,win,session,active,emit,benchmark,leaveFull}) {
  const children = new Map(), gestures = new WeakMap();
  // A page can open a window only right after a real click, Enter or Space
  // in the same document. `opener` is a tab or a popup entry.
  const documentOf = opener => opener.child ? opener.epoch : opener.generation;
  function gesture(opener, input) {
    if (!input || input.isAutoRepeat || input.isComposing) return;
    if (input.type === 'mouseDown' && ['left','middle'].includes(input.button) ||
        input.type === 'keyDown' && ['Enter',' '].includes(input.key)) {
      gestures.set(opener,{document:documentOf(opener),at:performance.now(),
        tab:input.button === 'middle' || input.control || input.modifiers?.includes('control')});
    }
  }
  function present(child) {
    if (child.isDestroyed()) return;
    if (child.isMinimized?.()) child.restore();
    child.show();
    child.focus?.();
  }
  function close(entry) {
    if (children.get(entry.id) !== entry) return;
    children.delete(entry.id);
    gestures.delete(entry);
    for (const other of [...children.values()]) if (other.parent === entry) close(other);
    if (!entry.child.isDestroyed()) entry.child.destroy();
  }
  // Closing or navigating a tab closes the windows it opened.
  function revoke(t) {
    gestures.delete(t);
    for (const entry of [...children.values()]) if (entry.t === t) close(entry);
  }
  function source(id) {
    const entry = children.get(id);
    if (entry && !entry.child.isDestroyed()) return {tab:entry.t.tab, url:entry.url || entry.t.url};
  }
  function open(t,{url,disposition,postBody,features},parent=null) {
    const opener = parent || t;
    const click = gestures.get(opener);
    gestures.delete(opener);
    const deny = {action:'deny'};
    if (benchmark || !click || click.document !== documentOf(opener) ||
        performance.now()-click.at > GESTURE_MS || !webURL(t.url) ||
        (parent ? children.get(parent.id) !== parent : !active(t))) return deny;
    const blank = url === 'about:blank' || url === '';
    const link = webURL(url);
    if (!blank && !link) return deny;
    // target=_blank links and window.open without a size open as tabs. Only
    // sized windows become popups. A POST is never replayed into a tab.
    const sized = /(?:^|,)\s*(?:popup|width|height|left|top)\s*=/i.test(features || '');
    const separateTab = disposition === 'foreground-tab' &&
      (!sized || /(?:^|,)\s*(?:noopener|noreferrer)(?:=yes|=1)?\s*(?:,|$)/i.test(features || ''));
    if (link && !postBody && (click.tab || disposition === 'background-tab' || separateTab || !secure(link))) {
      emit({evt:'popup',url:link,foreground:disposition !== 'background-tab' && !click.tab,
        ...(t.private ? {private:true} : {})});
      return deny;
    }
    if ((!blank && !secure(link)) || !BrowserWindow || (parent && parent.parent)) return deny;
    // A second click replaces the opener's previous window. Answering
    // 'deny' would look like a blocked popup to the page.
    for (const entry of [...children.values()]) {
      if (entry.child.isDestroyed() || (entry.t === t && entry.parent === parent)) close(entry);
    }
    if (children.size >= MAX_POPUPS) return deny;
    leaveFull();
    const fixed = {parent:parent?.child || win, title:'Prism', frame:true, show:false, width:540,height:720,
      minWidth:320,minHeight:360,autoHideMenuBar:true,fullscreen:false,fullscreenable:false,
      alwaysOnTop:false,transparent:false,
      webPreferences:{...webPreferences,session:t.private ? t.wc.session : session,disableDialogs:false}};
    return {
      action:'allow',outlivesOpener:false,overrideBrowserWindowOptions:fixed,
      createWindow(options) {
        // Use the renderer Chromium made for this window.open. Position,
        // preload and frame options from the website are never used.
        const child = new BrowserWindow({...fixed,webContents:options.webContents});
        const wc = child.webContents, id = wc.id;
        const entry = {id,t,child,parent,epoch:0,url:link || opener.url,blank};
        children.set(id,entry);
        child.once('closed',() => close(entry));
        wc.once('destroyed',() => close(entry));
        child.on('blur',() => gestures.delete(entry));
        child.on('page-title-updated',event => event.preventDefault());
        child.setMenu(null);
        wc.setWindowOpenHandler(details => open(t,details,entry));
        wc.on('will-attach-webview',event => event.preventDefault());
        // Show only the origin. A page title could imitate another site.
        function title(address) {
          if (!child.isDestroyed()) child.setTitle(address ? new URL(address).origin + '  —  Prism' : 'Prism');
        }
        title(blank ? opener.url : null);
        function guard(event,legacy) {
          const dest = event.url ?? legacy;
          if (!source(id)) return event.preventDefault();
          if (dest === 'about:blank' && (entry.blank || event.isMainFrame === false)) return;
          if (event.isMainFrame === false && dest === 'about:srcdoc') return;
          if (!secure(dest)) event.preventDefault();
        }
        wc.on('will-frame-navigate',guard);
        wc.on('will-redirect',guard);
        wc.on('did-start-navigation',(event,url,same,main) => {
          if (!(event.isMainFrame ?? main) || (event.isSameDocument ?? same)) return;
          entry.epoch++;
          gestures.delete(entry);
          for (const other of [...children.values()]) if (other.parent === entry) close(other);
          entry.url = secure(event.url ?? url) || (entry.blank ? opener.url : '');
          title(null);
        });
        function committed(address) {
          if (address !== 'about:blank') entry.blank = false;
          entry.url = secure(address) || (entry.blank ? opener.url : '');
          title(entry.url);
        }
        wc.on('did-navigate',(_event,address) => committed(address));
        wc.on('did-navigate-in-page',(_event,address,main) => {if (main) committed(address);});
        wc.on('did-stop-loading',() => committed(wc.getURL()));
        wc.on('before-mouse-event',(_event,mouse) => gesture(entry,mouse));
        wc.on('before-input-event',(event,input) => {
          gesture(entry,input);
          if (input.type === 'keyDown' && input.control && input.key.toLowerCase() === 'w') {
            event.preventDefault();
            child.destroy();
          }
        });
        wc.once('render-process-gone',() => {if (!child.isDestroyed()) child.destroy();});
        present(child);
        return wc;
      },
    };
  }
  return {
    open, revoke, source,
    gesture(t,input) { if (active(t)) gesture(t,input); },
    clear:t => gestures.delete(t),
  };
}

module.exports = {popupManager};
