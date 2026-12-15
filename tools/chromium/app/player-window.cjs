'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {webPreferences} = require('./policy.cjs');
const {nowPlaying} = require('./now-playing.cjs');

const address = 'prism-ui://player/';

// A collapsed player owns only the strip occupied by its icons.
const compact = layout => layout.home && layout.rect?.h<(layout.horizontal?732:662);
function playerBounds(layout, state, expandedId=null) {
  const {rect,home,horizontal,blocked} = layout;
  if (!home || blocked || !rect || !state.items.length || rect.w<292 || rect.h<195) return null;
  // Avoid covering the Home search field on small windows. The user can
  // still expand the player explicitly from the compact source button.
  const expanded = !!state.selected && (!compact(layout) || expandedId===state.selected);
  const gap = rect.w<430 ? 10 : 18;
  // In a short window, use the same row as Customize instead of stacking
  // above it and covering the search field and pinned sites.
  const tight = rect.h<620;
  const beside = horizontal && compact(layout);
  const right = beside ? 58 : gap;
  const max = rect.w - right - gap;
  const slots = Math.min(state.items.length,Math.floor((max+6)/58));
  const width = expanded ? Math.min(386,max) : slots*58-6;
  const height = expanded ? (tight ? 98 : 112) : 52;
  const bottom = horizontal && !beside ? 62 : tight ? 10 : gap;
  return {x:rect.x+rect.w-right-width,y:rect.y+rect.h-bottom-height,width,height,expanded};
}

function createPlayer({win,WebContentsView,session,emit,evaluate,online,key}) {
  // This ephemeral session has one local resource and no shell bridge.
  session.setPermissionCheckHandler(()=>false);
  session.setPermissionRequestHandler((_wc,_permission,done)=>done(false));
  session.on('will-download',event=>event.preventDefault());
  session.protocol.handle('prism-ui',async request=>{
    if (request.url!==address || request.method!=='GET') return new Response(null,{status:404});
    return new Response(await fs.promises.readFile(path.join(__dirname,'player.html')), {
      headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; script-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:"}
    });
  });
  let state={items:[],selected:null}, layout={}, view, loaded=false, last='', glass='', expandedId=null;
  const hub=nowPlaying({emit,online,evaluate,render(next){state=next;paint(true);}});
  function backing(rect) {
    const change = JSON.stringify(rect);
    if (glass===change) return;
    glass=change;
    emit({evt:'playerBounds',rect});
  }
  function release() {
    backing(null);
    const old=view;
    view=null;
    loaded=false;
    last='';
    if (!old) return;
    if (!win.isDestroyed()) win.contentView.removeChildView(old);
    if (!old.webContents.isDestroyed()) old.webContents.close({waitForBeforeUnload:false});
  }
  function create() {
    const local=view=new WebContentsView({webPreferences:{...webPreferences,session,
      preload:path.join(__dirname,'player-preload.cjs')}});
    local.setBackgroundColor('#00000000');
    local.setVisible(false);
    win.contentView.addChildView(local);
    const wc=local.webContents;
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for (const name of ['will-attach-webview','will-frame-navigate','will-redirect']) {
      wc.on(name,event=>event.preventDefault());
    }
    wc.on('before-input-event',key);
    wc.on('render-process-gone',()=>{if (view===local) release();});
    wc.ipc.on('prism:transport',(event,msg)=>{
      if (view!==local || !loaded || !local.getVisible() || wc.isDestroyed() ||
          event.senderFrame!==wc.mainFrame || event.senderFrame.url!==address) return;
      if (msg?.action==='expand' && compact(layout)) expandedId=msg.id;
      hub.control(msg).catch(()=>{});
    });
    wc.loadURL(address).then(()=>{
      if (view!==local || wc.isDestroyed()) return;
      loaded=true;
      paint(true);
    }).catch(()=>{ if (view===local) release(); });
  }
  function paint(update=false) {
    if (win.isDestroyed() || !online() || !layout.home || !state.items.length) return release();
    if (!compact(layout) || state.selected!==expandedId) expandedId=null;
    const rect=playerBounds(layout,state,expandedId);
    if (!rect) {
      if (last) {
        view?.setVisible(false);
        backing(null);
        last='';
      }
      return;
    }
    if (!view) return create();
    if (!loaded || view.webContents.isDestroyed()) return;
    const {expanded,...bounds}=rect;
    const pos=JSON.stringify([rect,layout.motion,layout.playerOpacity,layout.playerLight]);
    if (!update && pos===last) return;
    if (pos!==last) {
      view.setBounds(bounds);
      backing({...bounds,icons:expanded ? 0 : (bounds.width+6)/58});
      last=pos;
    }
    const items=state.items.map(item=>({
      ...item, art:expanded && item.id!==state.selected ? '' : item.art
    }));
    view.webContents.send('prism:playing',{items,selected:expanded ? state.selected : null,
      motion:layout.motion,opacity:layout.playerOpacity,light:layout.playerLight});
    if (!view.getVisible()) view.setVisible(true);
  }
  return {
    watch:hub.watch, forget:hub.forget,
    place(next){layout=next;hub.setHome(!!next.home);paint();},
    close(){hub.setHome(false);release();}
  };
}
module.exports = {createPlayer,playerBounds};
