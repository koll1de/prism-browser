'use strict';

// This probe only handles DOM operations. It never has access to a browser
// bridge, files, downloads, the clipboard or other frames.
function listenForVideo(preview) {
  if (globalThis.__prismVideoTarget) return;
  let selection, serial = 0, closePicker;
  // Frame length per video, measured while it plays, and A-B loop sections.
  const frames = new WeakMap(), sections = new WeakMap();
  function measure(v) {
    if (frames.has(v) || !v.requestVideoFrameCallback) return;
    frames.set(v, 0);
    let last, best = Infinity, count = 0;
    const tick = (_now, meta) => {
      const step = last === undefined ? 0 : meta.mediaTime - last;
      last = meta.mediaTime;
      if (step > 0.004 && step < 0.2) best = Math.min(best, step);
      if (++count < 12) v.requestVideoFrameCallback(tick);
      else if (best < Infinity) frames.set(v, best);
      else frames.delete(v);
    };
    v.requestVideoFrameCallback(tick);
  }
  function step(v, direction) {
    if (!v.paused) v.pause();
    const length = frames.get(v) || 1 / 30;
    const end = Number.isFinite(v.duration) ? v.duration : Infinity;
    v.currentTime = Math.min(end, Math.max(0, v.currentTime + direction * length));
    return true;
  }
  function section(v, edge) {
    const time = v.currentTime;
    const old = sections.get(v) || {start:0, end:null};
    const next = edge === 'start' ? {start:time, end:old.end !== null && old.end > time ? old.end : null}
      : {start:old.start < time ? old.start : 0, end:time};
    if (!sections.has(v)) {
      // Jump back at the end of the section, on every painted frame when
      // the browser can report them, otherwise on each time update.
      const check = () => {
        const range = sections.get(v);
        if (range && range.end !== null && !v.paused && v.currentTime >= range.end) v.currentTime = range.start;
      };
      const frame = () => { if (sections.has(v)) { check(); v.requestVideoFrameCallback(frame); } };
      if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(frame);
      v.addEventListener('timeupdate', check);
    }
    sections.set(v, next);
    if (edge === 'start' && v.currentTime !== time) v.currentTime = time;
    return true;
  }

  // elementsFromPoint lists covered elements too. Keep site links and cards
  // on top of a background video clickable, including when the picture itself
  // ignores pointer events. Transparent player surfaces and controls still work.
  function covered(target, items, video) {
    const link = target.closest('a[href],area[href],[role=link]');
    if (link && !link.contains(video)) return true;
    const control = target.closest('button,[role=button],[role=slider],[role=switch]');
    for (const layer of items) {
      if (layer === video || layer.contains?.(video)) break;
      if (control && (layer === control || control.contains(layer))) continue;
      const style = getComputedStyle(layer);
      if (Number(style.opacity) < .95) continue;
      if (layer.matches?.('img,canvas,iframe,embed,object') || /url\(/i.test(style.backgroundImage)) return true;
      const color = style.backgroundColor;
      if (!color || color === 'transparent') continue;
      // Computed alpha is either the fourth rgba component or follows a slash.
      const alpha = /(?:^rgba\([^,]+,[^,]+,[^,]+,|\/)\s*([\d.]+)\s*\)$/i.exec(color);
      if (!alpha || Number(alpha[1]) >= .95) return true;
    }
    return false;
  }

  function videoAt(event) {
    const target = event.composedPath()[0];
    if (target instanceof HTMLVideoElement) return target;
    if (!(target instanceof Element) || target.closest('input,textarea,select,[contenteditable=true]')) return;
    const {clientX:x,clientY:y} = event;
    const root = target.getRootNode();
    const items = root.elementsFromPoint?.(x,y) || [target];
    const dialog = target.closest('dialog,[role=dialog],[aria-modal=true],[role=menu]');
    // Many players put a transparent click surface over the picture.
    const under = items.find(el=>el instanceof HTMLVideoElement);
    if (under && (!dialog || dialog.contains(under))) {
      if (!covered(target,items,under)) return under;
      return;
    }
    // A separate overlay and a pointer-events:none video can be siblings
    // anywhere in the document. Require a visible picture under the point.
    const candidates = (dialog || root).querySelectorAll('video');
    for (let i=0; i<Math.min(candidates.length,96); i++) {
      const el = candidates[i], r = el.getBoundingClientRect();
      if (x<r.left || x>=r.right || y<r.top || y>=r.bottom) continue;
      if (getComputedStyle(el).pointerEvents==='none' &&
          el.checkVisibility({opacityProperty:true,visibilityProperty:true}) && !covered(target,items,el)) return el;
    }
  }

  function remember(event) {
    if (!event.isTrusted) return;
    selection = null;
    if (event.shiftKey && event.button===2) return;
    const v = videoAt(event);
    if (!v || (preview && v.id!=='tikTokVideo')) return;
    selection = {v, src:v.currentSrc, attr:v.getAttribute('src'), stream:v.srcObject, id:++serial, time:performance.now(),
      x:event.clientX, y:event.clientY};
    return true;
  }
  // Some pages cancel contextmenu from an earlier capture listener. Keep
  // the trusted right-button release as a fallback for those players.
  window.addEventListener('pointerup',event=>{
    if (event.button===2) remember(event);
  },true);
  window.addEventListener('contextmenu', event => {
    // Keep Chromium's default context-menu event, without a second menu
    // from a site's custom player. Shift leaves the event with the site.
    if (remember(event)) event.stopImmediatePropagation();
  },true);
  // currentSrc can report the old resource while a new load is starting.
  window.addEventListener('emptied',e=>{ if (e.target===selection?.v) selection=null; },true);
  window.addEventListener('pagehide',()=>{ selection=null;closePicker?.(); });

  function override(el, property, value) {
    const original = el.style.getPropertyValue(property);
    const priority = el.style.getPropertyPriority(property);
    el.style.setProperty(property,value,'important');
    return () => {
      if (el.style.getPropertyValue(property)===value) el.style.setProperty(property,original,priority);
    };
  }

  // Native frame commands hit-test at execution time. Let them reach
  // the actual decoder, even under a transparent control or caption.
  function expose({v,x,y}, picture) {
    const root = v.getRootNode();
    const restore = [];
    const reset = () => { for (const undo of restore.reverse()) undo(); };
    let hit = v;
    if (picture) {
      hit = picture.host;
      const inert = hit.inert;
      hit.inert = false;
      restore.push(()=>{hit.inert=inert;},override(picture.picture,'pointer-events','auto'));
    }
    if (getComputedStyle(hit).pointerEvents==='none') restore.push(override(hit,'pointer-events','auto'));
    for (let i=0; i<16; i++) {
      const top = root.elementFromPoint(x,y);
      if (top===hit) {
        if (restore.length) setTimeout(reset,140);
        return true;
      }
      if (!top || top===document.body || top===document.documentElement || top.contains(hit)) break;
      restore.push(override(top,'pointer-events','none'));
    }
    reset();
    return false;
  }

  // A local, reversible element picker. No selectors are uploaded or
  // persisted. Escape exits, and Undo restores the previous inline style.
  function pick(x,y) {
    closePicker?.();
    const parent = document.fullscreenElement || document.body;
    if (!parent) return false;
    const host = document.createElement('div');
    host.style.cssText='all:initial!important;pointer-events:none!important;position:fixed!important;inset:0!important;z-index:2147483647!important';
    const root = host.attachShadow({mode:'closed'});
    const box = document.createElement('div'), label = document.createElement('button');
    box.style.cssText='position:fixed;outline:2px solid #79baff;background:#72aeff24;border-radius:4px';
    label.type='button';
    label.textContent='Click to hide     Esc to cancel';
    label.style.cssText='position:fixed;top:14px;left:50%;transform:translateX(-50%);white-space:pre;font:500 13px system-ui;color:#f1f3fc;background:#171820f5;border:1px solid #aebede50;padding:9px 14px;border-radius:11px;box-shadow:0 4px 16px #0005';
    root.append(box,label);
    parent.append(host);
    const controller = new AbortController();
    const options = {capture:true,signal:controller.signal};
    let target, timeout;
    const close = closePicker = () => { controller.abort(); clearTimeout(timeout); host.remove(); closePicker=null; };
    const mark = (x,y) => {
      const el = document.elementFromPoint(x,y);
      target = el && el!==document.documentElement && el!==document.body && el!==parent ? el : null;
      box.hidden = !target;
      if (!target) return;
      const r = target.getBoundingClientRect();
      Object.assign(box.style,{left:r.left+'px',top:r.top+'px',width:r.width+'px',height:r.height+'px'});
    };
    mark(x,y);
    const consume = e => { e.preventDefault(); e.stopImmediatePropagation(); };
    for (const type of ['pointerdown','pointerup','mousedown','mouseup']) window.addEventListener(type,consume,options);
    window.addEventListener('pointermove',e=>mark(e.clientX,e.clientY),options);
    window.addEventListener('keydown',e=>{if(e.key==='Escape'){consume(e);close();}},options);
    window.addEventListener('contextmenu',e=>{consume(e);close();},options);
    window.addEventListener('click',e=>{
      if (!e.isTrusted) return;
      consume(e);
      mark(e.clientX,e.clientY);
      if (!target) return close();
      controller.abort();
      box.remove();
      const undo = override(target,'display','none');
      label.textContent='Hidden     Undo';
      label.style.pointerEvents='auto';
      label.style.cursor='pointer';
      label.onclick = e=>{consume(e);undo();close();};
      timeout=setTimeout(close,7000);
    },options);
    return true;
  }

  async function action(name,id) {
    const s = selection;
    if (!s || (name==='take' ? s.used || performance.now()-s.time>2000 : s.id!==id)) return null;
    const v = s.v;
    if (!v.isConnected || v.currentSrc!==s.src || v.getAttribute('src')!==s.attr ||
        v.srcObject!==s.stream || !v.getClientRects().length) return null;
    const sync = globalThis.__prismPicture?.current;
    const picture = sync?.video===v ? sync : null;
    const screen = picture?.picture || v;
    const pip = v.getRootNode().pictureInPictureElement===v ||
      screen.getRootNode().pictureInPictureElement===screen;
    switch (name) {
      case 'take':
        s.used=true;
        if (!v.paused) measure(v);
        return {id:s.id, src:!s.stream && !v.mediaKeys && s.src.length<=16384 ? s.src : '',
          loop:v.loop, controls:v.controls, live:v.duration===Infinity || !!s.stream,
          frame:!v.mediaKeys && v.readyState>=2 && v.videoWidth>0,
          time:Number.isFinite(v.currentTime) ? v.currentTime : 0,
          section:sections.get(v) || null, step:!s.stream && Number.isFinite(v.duration),
          download:!v.mediaKeys && !v.controlsList?.contains('nodownload'),
          pip, canPip:pip || (document.pictureInPictureEnabled && !v.disablePictureInPicture &&
            !screen.disablePictureInPicture && screen.readyState>=1 && screen.videoWidth>0 && !!screen.requestPictureInPicture)};
      case 'check': return true;
      case 'loop': v.loop=!v.loop; return true;
      case 'frameBack': return step(v, -1);
      case 'frameNext': return step(v, 1);
      case 'loopStart': return section(v, 'start');
      case 'loopEnd': return section(v, 'end');
      case 'loopClear': return sections.delete(v);
      case 'controls': v.controls=!v.controls; return true;
      case 'pip':
        if (pip) await document.exitPictureInPicture();
        else await screen.requestPictureInPicture();
        return true;
      case 'point': return !v.mediaKeys && v.readyState>=2 && expose(s,picture);
      case 'pause':
        if (!v.paused && !v.ended) { s.resume=true; v.pause(); }
        return true;
      case 'resume':
        if (s.resume && v.paused && !v.ended) await v.play().catch(()=>{});
        s.resume=false;
        return true;
      case 'block': return !preview && pick(s.x,s.y);
      default: return false;
    }
  }
  Object.defineProperty(globalThis,'__prismVideoTarget',{value:action,configurable:true});
}
module.exports = {listenForVideo};
