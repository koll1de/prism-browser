'use strict';

// Each website is a native view above the shell. Its clip is one pixel
// inside the rounded border of #view. Fullscreen uses the entire viewport.
const PAGE_RADIUS = 19;

function scrollCSS(mode) {
  if (mode === 'system') return '';
  const slim = mode === 'slim';
  return `@media (forced-colors:none) {
    :root { scrollbar-width:auto !important; scrollbar-color:auto !important }
    ::-webkit-scrollbar { width:${slim ? 7 : 12}px; height:${slim ? 7 : 12}px; background:transparent }
    ::-webkit-scrollbar-track, ::-webkit-scrollbar-corner { background:transparent }
    ::-webkit-scrollbar-button { display:none; height:0; width:0 }
    ::-webkit-scrollbar-thumb {
      min-height:32px; min-width:32px; border:${slim ? 2 : 3}px solid transparent;
      border-radius:999px; background:rgba(127,136,157,.61) padding-box;
    }
    ::-webkit-scrollbar-thumb:hover { background-color:rgba(124,146,183,.87) }
    ::-webkit-scrollbar-thumb:active { background-color:#7798cc }
  }`;
}

function pageStyle(view) {
  const wc = view.webContents;
  let mode = 'prism', key, radius, ready = false, change = 0;
  // A setting can change during an insertion. Discard out-of-order keys
  // without affecting the stylesheet for the current document.
  const remove = id => { if (id && !wc.isDestroyed()) wc.removeInsertedCSS(id).catch(()=>{}); };
  async function apply() {
    const version = ++change;
    if (!ready || wc.isDestroyed()) return;
    remove(key);
    key = null;
    const css = scrollCSS(mode);
    if (!css) return;
    const id = await wc.insertCSS(css,{cssOrigin:'user'}).catch(()=>null);
    if (version === change) key = id;
    else remove(id);
  }
  wc.on('did-navigate',()=>{ change++; ready = false; key = null; });
  wc.on('dom-ready',()=>{
    ready = /^https?:/.test(wc.getURL());
    if (ready) apply();
  });
  return function update(screen, value = 'prism') {
    const next = screen ? 0 : PAGE_RADIUS;
    if (radius !== next) {
      view.setBorderRadius?.(next);
      radius = next;
    }
    if (mode !== value) {
      mode = value;
      apply();
    }
  };
}
module.exports = {pageStyle,scrollCSS,PAGE_RADIUS};
