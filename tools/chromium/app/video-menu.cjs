'use strict';
const {win32} = require('node:path');
const {webURL,SHELL} = require('./policy.cjs');
const {movieExtension,movieType,videoDestination} = require('./downloads.cjs');
const {listenForVideo} = require('./video-target.cjs');

function capabilities(state, params, preview) {
  const native = params.mediaType==='video' ? params.mediaFlags : null;
  const src = webURL(state.src);
  const url = preview || !src || (native && params.srcURL && src!==webURL(params.srcURL)) ? null : src;
  return {url, loop:!state.live && native?.canLoop!==false, controls:native?.canToggleControls!==false,
    frame:state.frame===true && !native?.inError,
    save:!!url && state.download===true && !state.live && native?.canSave!==false &&
      !/\.(m3u8?|mpd)$/i.test(new URL(url).pathname),
    pip:state.pip===true || (state.canPip===true && native?.canShowPictureInPicture!==false),
    step:state.step===true && !state.live && native?.inError!==true};
}

// 75.4 seconds reads 1:15.4, so a section can be set to the tenth.
function clock(seconds) {
  const tenths = Math.round(Math.max(0, Number(seconds) || 0) * 10);
  const whole = Math.floor(tenths / 10);
  const h = Math.floor(whole / 3600), m = Math.floor(whole / 60) % 60;
  const sec = String(whole % 60).padStart(2, '0') + '.' + (tenths % 10);
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + sec;
}

function videoItems(state, available, preview, choose) {
  const item = (id,label,enabled,checked) => ({id,label,enabled,click:()=>choose(id),
    ...(checked===undefined ? {} : {type:'checkbox',checked:checked===true})});
  const range = state.section;
  const steps = available.step ? [
    {type:'separator'},
    item('frameBack','Previous frame',true),
    item('frameNext','Next frame',true),
    item('loopStart','Loop from ' + clock(state.time),true),
    ...(range?.end != null || (range && state.time > range.start) ?
      [item('loopEnd','Loop until ' + clock(state.time),!range || state.time > range.start)] : []),
    ...(range ? [item('loopClear','Clear loop ' + clock(range.start) + ' to ' +
      (range.end == null ? 'end' : clock(range.end)),true)] : []),
  ] : [];
  return [
    item('loop','Loop',available.loop,state.loop),
    item('controls','Show all controls',available.controls,state.controls),
    {type:'separator'},
    item('open','Open video in new tab',!!available.url),
    item('saveFrame','Save video frame as…',available.frame),
    item('save','Save video as…',available.save),
    item('copyFrame','Copy video frame',available.frame),
    item('copy','Copy video address',!!available.url),
    item('pip',state.pip ? 'Exit picture in picture' : 'Picture in picture (stays on top)',available.pip),
    ...steps,
    ...(!preview ? [{type:'separator'},item('block','Block elements',true),item('inspect','Inspect',true)] : [])
  ];
}

function saveOptions(url, directory) {
  let name = 'Video frame.png', extension = 'png';
  if (url) {
    const part = new URL(url).pathname.split('/').pop();
    extension = movieType(url);
    if (!extension) return {title:'Save video in original format',defaultPath:win32.join(directory,'Video'),
      filters:[{name:'Original video (extension added automatically)',extensions:['*']}]};
    name = /^[\p{L}\d _-][\p{L}\d _.-]{0,96}$/u.test(part) && movieExtension.test(part) &&
      videoDestination(win32.join(directory,part),false) ? part : 'Video.'+extension;
  }
  return {title:url?'Save video as':'Save video frame as',defaultPath:win32.join(directory,name),
    filters:[{name:url?'Video':'PNG image',extensions:[extension]}]};
}

// Only the native menu owns privileged actions. The top document uses the
// existing isolated media world. Embedded players use fixed DOM-only code
// in the frame that Chromium identified, with no preload or website IPC.
function installVideoMenu({wc,win,view,active,preview=false,open,notify,Menu,clipboard,dialog,app,saveAs,pageMenu,folder}) {
  const setup = '('+listenForVideo.toString()+')('+preview+')';
  let ticket=0, navigation=0, popup, fallback;
  function cancel() {
    clearTimeout(fallback);
    ticket++;
    const old = popup;
    popup = null;
    if (old && !win.isDestroyed()) old.closePopup(win);
  }
  function valid(frame) {
    try {
      return !!frame && !wc.isDestroyed() && !frame.isDestroyed() && !frame.detached &&
        frame.top===wc.mainFrame && (preview ? frame===wc.mainFrame && frame.url===SHELL :
          /^https?:\/\//i.test(frame.url) || (frame.parent && /^(about:(blank|srcdoc)$|blob:https?:\/\/)/i.test(frame.url)));
    } catch { return false; }
  }
  async function run(frame,code,gesture=false) {
    if (!valid(frame)) return null;
    let timer;
    try {
      const result = frame===wc.mainFrame ? wc.executeJavaScriptInIsolatedWorld(1001,[{code}],gesture) :
        frame.executeJavaScript(code,gesture);
      return await Promise.race([result,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1800);})]);
    } catch { return null; }
    finally { clearTimeout(timer); }
  }
  wc.on('dom-ready',()=>{ void run(wc.mainFrame,setup); });
  if (!preview) wc.on('frame-created',(_e,{frame})=>{
    if (frame.parent) frame.on('dom-ready',()=>{void run(frame,setup);});
  });
  function navigated() { navigation++; cancel(); }
  wc.on('did-start-navigation',event=>{if(event.isMainFrame) navigated();});
  wc.on('did-navigate-in-page',(_e,_url,main)=>{if(main) navigated();});
  wc.once('destroyed',cancel);

  async function show(params,frame) {
    cancel();
    const owner=ticket, address=frame.url, documentId=navigation;
    const sameDocument=()=>documentId===navigation && valid(frame) && frame.url===address;
    const current=()=>owner===ticket && sameDocument() && active();
    const state=await run(frame,'globalThis.__prismVideoTarget?.("take")');
    if (!current() || !Number.isSafeInteger(state?.id) || typeof state.loop!=='boolean' ||
        typeof state.controls!=='boolean') return false;
    const {id}=state, {x,y}=params;
    const available=capabilities(state,params,preview);
    const command=name=>run(frame,'globalThis.__prismVideoTarget?.("'+name+'",'+id+')',name==='pip');
    const check=async name=>current() && (await command(name))===true && current();
    async function save(frameOnly) {
      const url = frameOnly ? null : available.url.split('#')[0];
      if (frameOnly && !await check('pause')) return false;
      try {
        const options=saveOptions(url,folder?.() || app.getPath('downloads'));
        const {canceled,filePath}=await dialog.showSaveDialog(win,options);
        if (canceled) return true;
        if (!current() || !videoDestination(filePath,frameOnly,!!url && !movieType(url))) return false;
        // Only a foreground menu may confirm the destination. After that
        // the document owns the save, independent of the menu or active tab.
        let reason;
        const ok=await saveAs({contents:wc,frame,file:filePath,url,current:sameDocument,
          onError:message=>{reason=message;},
          prepare:async()=>sameDocument() && (await command(frameOnly?'point':'check'))===true,
          start:()=>{
            if (frameOnly) frame.saveVideoFrameAs(x,y);
            else wc.downloadURL(url);
            return true;
          }});
        if (!ok) notify(reason || 'Could not start the save. Please try again.');
        return true;
      } finally {
        if (frameOnly) await command('resume');
      }
    }
    async function choose(name) {
      if (!await check('check')) return;
      switch (name) {
        case 'open': open(available.url); break;
        case 'copy': clipboard.writeText(available.url); break;
        case 'save': return save(false);
        case 'saveFrame': return save(true);
        case 'copyFrame':
          if (!await check('point')) return false;
          frame.copyVideoFrameAt(x,y);
          break;
        case 'inspect':
          if (!wc.isDevToolsOpened()) wc.openDevTools({mode:'detach'});
          wc.inspectElement(x,y);
          break;
        default: return check(name);
      }
      return true;
    }
    const fail=()=>{if(current()) notify('That video action is unavailable.');};
    const items=videoItems(state,available,preview,name=>{
      if (!current() || !items.some(item=>item.id===name && item.enabled)) return;
      choose(name).then(ok=>{if(ok===false)fail();},fail);
    });
    const menu=popup=Menu.buildFromTemplate(items);
    const offset=view?.getBounds() || {x:0,y:0};
    menu.popup({window:win,frame,x:x+offset.x,y:y+offset.y,sourceType:params.menuSourceType,
      callback(){ if (popup===menu) popup=null; }});
    return true;
  }
  wc.on('before-mouse-event',(_event,input)=>{
    if (input?.type!=='mouseUp' || input.button!=='right' || input.modifiers?.includes('shift') ||
        !active() || !Number.isFinite(input.x) || !Number.isFinite(input.y)) return;
    clearTimeout(fallback);
    const frame=wc.focusedFrame || wc.mainFrame;
    // No synthetic page event can start this timer. A normal Chromium
    // context-menu event cancels it, and take() consumes a target once.
    fallback=setTimeout(()=>{
      if (valid(frame) && active() && !popup) {
        show({x:Math.round(input.x),y:Math.round(input.y)},frame).catch(()=>{});
      }
    },120);
    fallback.unref();
  });
  const alive=()=>active() && !wc.isDestroyed();
  wc.on('context-menu',(event,params)=>{
    clearTimeout(fallback);
    const frame=params.frame;
    if (!valid(frame) || !active() || !Number.isInteger(params.x) || !Number.isInteger(params.y)) return;
    // Text fields, links, images and selections get the normal page menu.
    if (params.isEditable || (params.mediaType!=='video' && (params.linkURL || params.selectionText ||
        params.mediaType==='image'))) return pageMenu?.(params);
    if (params.mediaType==='video') event.preventDefault();
    show(params,frame).then(shown=>{ if (!shown && alive()) pageMenu?.(params); },()=>{});
  });
  return {cancel};
}
module.exports={installVideoMenu,capabilities,videoItems,saveOptions,clock};
