'use strict';
const {webURL} = require('./policy.cjs');

// The normal right-click menu for web pages: links, selected text, text
// fields, images and the page itself. Videos keep their own menu.
// Chromium's EyeDropper samples any pixel on screen, not only the page.
// It runs in an isolated world, so the page never sees the picked colour.
async function pickColor(wc) {
  const code = 'typeof EyeDropper === "function" ? new EyeDropper().open().then(r => r.sRGBHex, () => "") : null';
  const hex = await wc.executeJavaScriptInIsolatedWorld(1002, [{code}], true);
  return typeof hex === 'string' && /^#[0-9a-f]{6}$/i.test(hex) ? hex.toLowerCase() : hex === null ? null : '';
}

function pageMenuItems({params, canBack, canForward, openTab, navigate, wc, clipboard, search, notify}) {
  const items = [];
  const link = webURL(params.linkURL || '');
  const image = params.mediaType === 'image' ? webURL(params.srcURL || '') : null;
  const selected = String(params.selectionText || '').trim();
  const sep = () => { if (items.length && items.at(-1).type !== 'separator') items.push({type:'separator'}); };
  if (link) {
    items.push({label:'Open link in new tab', click:() => openTab(link, false)});
    items.push({label:'Copy link address', click:() => clipboard.writeText(link)});
  }
  if (image) {
    sep();
    items.push({label:'Open image in new tab', click:() => openTab(image, false)});
    items.push({label:'Save image as…', click:() => wc.downloadURL(image)});
    items.push({label:'Copy image', click:() => wc.copyImageAt(params.x, params.y)});
    items.push({label:'Copy image address', click:() => clipboard.writeText(image)});
  }
  if (params.isEditable) {
    const f = params.editFlags || {};
    sep();
    items.push({label:'Undo', click:() => wc.undo(), enabled:f.canUndo !== false});
    items.push({label:'Redo', click:() => wc.redo(), enabled:f.canRedo !== false});
    sep();
    items.push({label:'Cut', click:() => wc.cut(), enabled:f.canCut !== false});
    items.push({label:'Copy', click:() => wc.copy(), enabled:f.canCopy !== false});
    items.push({label:'Paste', click:() => wc.paste(), enabled:f.canPaste !== false});
    items.push({label:'Select all', click:() => wc.selectAll(), enabled:f.canSelectAll !== false});
  } else if (selected) {
    sep();
    items.push({label:'Copy', click:() => wc.copy()});
    const short = selected.length > 24 ? selected.slice(0, 24) + '…' : selected;
    const query = search(selected);
    if (query) items.push({label:'Search DuckDuckGo for “' + short + '”', click:() => openTab(query, true)});
  }
  if (!link && !image && !params.isEditable && !selected) {
    items.push({label:'Back', enabled:canBack, click:() => navigate('back')});
    items.push({label:'Forward', enabled:canForward, click:() => navigate('forward')});
    items.push({label:'Reload', click:() => navigate('reload')});
    items.push({label:'Print…', click:() => navigate('print')});
  }
  if (notify) {
    sep();
    items.push({label:'Pick a colour', click:() => pickColor(wc).then(hex => {
      if (hex) { clipboard.writeText(hex); notify(hex + ' copied'); }
      else if (hex === null) notify('The colour picker is not available in this version.');
    }, () => notify('Could not pick a colour.'))});
  }
  sep();
  items.push({label:'Inspect', click:() => {
    if (!wc.isDevToolsOpened()) wc.openDevTools({mode:'detach'});
    wc.inspectElement(params.x, params.y);
  }});
  return items;
}

function createPageMenu({Menu, clipboard, notify = null}) {
  let open = null;
  return function show({wc, win, view, params, openTab, navigate}) {
    if (wc.isDestroyed() || win.isDestroyed()) return;
    const h = wc.navigationHistory;
    const items = pageMenuItems({params, wc, clipboard, openTab, navigate, notify,
      canBack:h.canGoBack(), canForward:h.canGoForward(),
      search:text => webURL('https://duckduckgo.com/?q=' + encodeURIComponent(text.slice(0, 500)))});
    if (!items.length) return;
    if (open && !win.isDestroyed()) open.closePopup(win);
    const menu = open = Menu.buildFromTemplate(items);
    const offset = view?.getBounds() || {x:0, y:0};
    menu.popup({window:win, x:params.x + offset.x, y:params.y + offset.y,
      callback() { if (open === menu) open = null; }});
  };
}

module.exports = {createPageMenu, pageMenuItems, pickColor};
