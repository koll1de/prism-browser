'use strict';
const {publicTrack} = require('./soundcloud-player.cjs');
const {installSoundCloudBar} = require('./soundcloud-bar.cjs');

const mainSite = /^https:\/\/(?:www\.)?soundcloud\.com\//;

// Inspect only a native click or keypress in the selected tab. No preload,
// exposed API, network observer or code running in SoundCloud's JS world.
function playTarget(point, capturing=false) {
  const saved=globalThis.__prismCloudPress;
  globalThis.__prismCloudPress=null;
  if (!capturing && saved && performance.now()-saved.at<750 &&
      (point===saved.point || point && saved.point &&
        Math.abs(point.x-saved.point.x)<=1 && Math.abs(point.y-saved.point.y)<=1)) return saved.hit;
  let doc=document;
  let hit=point ? doc.elementFromPoint(point.x,point.y) : doc.activeElement;
  if (hit?.tagName==='IFRAME') {
    const rect=hit.getBoundingClientRect();
    doc=hit.contentDocument;
    if (!doc || doc.location.origin!==location.origin || !doc.location.pathname.startsWith('/n/')) return null;
    hit=point ? doc.elementFromPoint(point.x-rect.x,point.y-rect.y) : doc.activeElement;
  }
  if (!hit || hit.closest('form,textarea,input,select,[contenteditable]:not([contenteditable=false]),.modal,[role=dialog]')) return null;
  const bar=globalThis.__prismCloudBar;
  if (bar?.ownButton(hit) || (point===null && bar?.active())) return {bar:true};
  if (bar && hit.closest('.playControls__prev,.playControls__next')) {
    bar.watchQueue();
    return {queue:true};
  }
  // A press that can start the site's own player without a Play button
  // Prism can resolve: a waveform, a queue row, a track row or a tile.
  const starter=hit.closest('.queueItemView') || (!hit.closest('.playControls') && hit.closest(
    '.waveform,.sc-button-play,[class*="playButton" i],[class*="playableTile" i],[class*="trackItem" i],[class*="trackListItem" i]'));
  const other=starter ? {native:true} : null;
  // SoundCloud removes pointer events from a Play button after a failed
  // license check, leaving the button's parent as the hit target.
  let button=hit.closest('.playButton,.playControl,.sc-button-play,.queueItemView__playButton,button[aria-label^="Play " i]');
  if (!button) button=hit.closest('.soundTitle__playButton,.soundBadge__playButton,.sound__playButton,.playableTile__playButton')
    ?.querySelector('.playButton');
  if (!button && point===null && !hit.closest('button,a,[role=button]')) button=doc.querySelector('.playControl');
  if (!button) return other;
  if (button.matches('.playing,.sc-button-pause,[title="Pause" i]')) return null;
  const badge=button.matches('.playControl');
  const row=button.closest('.sound,.soundBadge,.searchItem,.soundList__item,.trackItem,.chartTrack,.playableTile,.audible,.queueItemView');
  const link=badge ? doc.querySelector('.playbackSoundBadge__titleLink[href]') :
    row?.querySelector('a.soundTitle__title[href],a.soundBadge__title[href],a.trackItem__trackTitle[href],'+
      'a.playableTile__mainHeading[href],.queueItemView__title a[href],a[itemprop="url"][href],a.sound__coverArt[href]');
  const target=link?.href || (button.closest('.fullHero,.listenContext,.listenHero') ? doc.location.href : '');
  if (!target || target.length>4096) return other;
  const url=URL.parse(target);
  if (!url || url.username || url.password || url.protocol!=='https:' ||
      !['https://soundcloud.com','https://www.soundcloud.com'].includes(url.origin)) return other;
  // Drop the nested desktop shell prefix, never a secret sharing suffix.
  if (doc!==document && url.origin===location.origin) url.pathname=url.pathname.replace(/^\/n\//,'/');
  if ([...url.searchParams.keys()].some(k=>/token|secret|private|pass|auth|code/i.test(k))) return other;
  const notices=Array.from(document.querySelectorAll('.drmLicenseError[role=alert]'));
  globalThis.__prismCloudClick={button:new WeakRef(button),notices:new WeakSet(notices)};
  bar?.prepare(url.href,button,globalThis.__prismCloudClick.notices);
  const slider=document.querySelector('.volume__sliderWrapper[aria-valuenow]');
  const muted=document.querySelector('.volume.muted,.volume.m-muted,.volume__button[title="Unmute" i]');
  const level=muted ? 0 : slider ? Number(slider.getAttribute('aria-valuenow'))/Number(slider.getAttribute('aria-valuemax')||1) : .6;
  return {url:url.origin+url.pathname,volume:Number.isFinite(level)?level:.6,
    protected:button.matches('.sc-button-disabled,[aria-disabled=true]') &&
      (notices.length>0 || !!globalThis.__prismCloudDisabled?.has(button) || !!bar?.known(button))};
}

function protectedNotice() {
  const click=globalThis.__prismCloudClick;
  if (!click) return false;
  const b=click.button.deref();
  const alerts=[...document.querySelectorAll('.drmLicenseError[role=alert]')];
  return alerts.some(n=>!click.notices.has(n)) ||
    !!(b?.matches('.sc-button-disabled,[aria-disabled=true]') && globalThis.__prismCloudDisabled?.has(b));
}

// A failed track can auto-skip to an unrelated song. Stop that transport
// before opening the exact public permalink captured at Play.
function pauseSkipped() {
  const click=globalThis.__prismCloudClick;
  const button=click?.button.deref();
  if (button?.isConnected) (globalThis.__prismCloudDisabled ??= new WeakSet()).add(button);
  if (!globalThis.__prismCloudBar?.active()) document.querySelector('.playControl.playing')?.click();
  else for (const media of document.querySelectorAll('audio')) if (!media.paused) media.pause();
  if (click && globalThis.__prismCloudBar) {
    globalThis.__prismCloudBar.hold();
  } else if (click) {
    const alerts=[...document.querySelectorAll('.drmLicenseError[role=alert]')];
    const alert=alerts.find(n=>!click.notices.has(n)) || alerts.at(-1);
    globalThis.__prismCloudError=alert ? new WeakRef(alert) : null;
  }
  globalThis.__prismCloudClick=null;
  return true;
}

// Only clear the matching warning after the widget actually advances.
function dismissPlayedError() {
  const alert=globalThis.__prismCloudError?.deref();
  globalThis.__prismCloudError=null;
  if (alert?.isConnected && alert.matches('.drmLicenseError[role=alert]'))
    alert.querySelector('.gritter-close')?.click();
}

// Pause the site's own player. Its audio element is usually not part of
// the page, so fall back to the transport button. The caller only asks
// while Chromium reports that this tab is playing.
function pauseNative() {
  let paused=0;
  for (const media of document.querySelectorAll('audio,video')) {
    if (!media.paused) {media.pause();paused++}
  }
  if (paused) return 'media';
  const control=document.querySelector('.playControls__play,.playControl');
  // With Prism's bar active this button shows the protected song, so its
  // class says nothing about the site's player.
  if (!control || !(globalThis.__prismCloudBar?.active() || control.matches('.playing'))) return null;
  control.click();
  return 'button';
}

// Close the warnings SoundCloud stacks up while it skips through other
// protected songs. Leave hidden ones and any that a pending press needs.
function dismissSkipped() {
  if (globalThis.__prismCloudClick || !globalThis.__prismCloudBar?.active()) return 0;
  let closed=0;
  for (const n of document.querySelectorAll('.drmLicenseError[role=alert]')) {
    if (n.style?.display==='none') continue;
    n.querySelector('.gritter-close')?.click();
    closed++;
  }
  return closed;
}

function watchNotices(readTarget,installBar) {
  if (globalThis.__prismCloudNotices || !document.body) return;
  const bar=globalThis.__prismCloudBar=document.createElement ? installBar() : null;
  // SoundCloud can replace the result with a sign-in prompt before our
  // main-process hit test runs. Snapshot just the Play target, in capture
  // phase. A matching native event is still required to open anything.
  const bound=new WeakSet();
  function bind(doc,frame) {
    if (!doc || bound.has(doc)) return;
    bound.add(doc);
    bar?.bind(doc);
    function remember(point) {
      const hit=readTarget(point,true);
      if (!hit) return;
      const press=globalThis.__prismCloudPress={point,hit,at:performance.now()};
      setTimeout(()=>{if (globalThis.__prismCloudPress===press) globalThis.__prismCloudPress=null;},750);
    }
    doc.addEventListener('pointerdown',e=>{
      if (!e.isTrusted || e.button!==0) return;
      const rect=frame?.getBoundingClientRect();
      remember({x:e.clientX+(rect?.x||0),y:e.clientY+(rect?.y||0)});
    },{capture:true,passive:true});
    doc.addEventListener('keydown',e=>{
      if (!e.isTrusted || e.repeat || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.key==='Enter' || e.key===' ' || e.key==='MediaPlayPause') remember(e.key==='Enter'?false:null);
    },{capture:true,passive:true});
  }
  function nested(f) {
    const d=f.contentDocument;
    if (d && d.location.origin===location.origin && d.location.pathname.startsWith('/n/')) bind(d,f);
  }
  bind(document);
  for (const f of document.querySelectorAll('iframe')) nested(f);
  document.addEventListener('load',e=>{if (e.target?.tagName==='IFRAME') nested(e.target);},true);
  const disabled=globalThis.__prismCloudDisabled ??= new WeakSet();
  const mark=()=>{
    if (!document.querySelector('.drmLicenseError[role=alert]')) return;
    const docs=[document];
    for (const f of document.querySelectorAll('iframe')) {
      const d=f.contentDocument;
      if (d && d.location.origin===location.origin && d.location.pathname.startsWith('/n/')) docs.push(d);
    }
    for (const d of docs) for (const b of d.querySelectorAll('.fullHero .playButton.sc-button-disabled'))
      disabled.add(b);
  };
  mark();
  // Notices can disappear before a second press. Remember the disabled
  // hero on this document only, without retaining titles or URLs.
  const observer=new MutationObserver(records=>{
    bar?.observe();
    for (const r of records) for (const node of r.addedNodes) {
      if (node.nodeType===1 && (node.matches('.drmLicenseError') || node.querySelector('.drmLicenseError'))) {
        mark();
        setTimeout(mark,300);
        return;
      }
    }
  });
  observer.observe(document.body,{childList:true,subtree:true});
  globalThis.__prismCloudNotices=observer;
}

function retryNestedOffline() {
  if (!navigator.onLine) return false;
  for (const f of document.querySelectorAll('iframe')) {
    const d=f.contentDocument;
    if (!d || d.location.origin!==location.origin || !d.location.pathname.startsWith('/n/') ||
        d.title!=='SoundCloud - Listen to music' || d.readyState!=='complete') continue;
    const text=d.body?.innerText?.trim();
    if (!text || text.length>600 || !/not available while you.re offline|offline nicht verfügbar/i.test(text)) continue;
    if (globalThis.__prismCloudRetry===f) return false;
    globalThis.__prismCloudRetry=f;
    d.defaultView.location.reload();
    return true;
  }
  return false;
}
const call=(fn, arg='')=>'('+fn.toString()+')('+arg+')';

// Use the uploader's first-party Download file control in this signed-in
// document. Never derive a file from a media playlist or the widget.
async function downloadTrack(path) {
  const bar=globalThis.__prismCloudBar;
  if (!bar || document.hidden) return 'busy';
  const page=bar.valid(document.location)===path && document.querySelector('.fullHero');
  const row=page || bar.find(path);
  const scope=page ? document.querySelector('.listenEngagement') : row;
  if (!scope) return 'open';
  const doc=scope.ownerDocument;
  const current=()=>!document.hidden && scope.isConnected && bar.pathOf(row)===path;
  const control=root=>Array.from(root.querySelectorAll(
    'button.sc-button-download,a.sc-button-download,button.sc-button-downloadOriginal,button[aria-label="Download file" i]'))
    .find(el=>{
      if (el.matches(':disabled,[aria-disabled=true],.sc-button-disabled,.sc-button-buy') || el.closest('form')) return false;
      // SoundCloud omits type on its own Download file button. The DOM
      // reports "submit" even without a form. Never submit a form,
      // including one associated by ID from outside the action menu.
      if (el.tagName==='BUTTON') return !el.form && (el.type==='button' ||
        el.type==='submit' && el.matches('.sc-button-download,.sc-button-downloadOriginal'));
      const url=URL.parse(el.href);
      return url?.protocol==='https:' && !url.username && !url.password && !url.port &&
        /^(?:(?:www|api-v2|api)\.)?soundcloud\.com$/.test(url.hostname) &&
        /\/download(?:\/|$)/.test(url.pathname);
    });
  const direct=control(scope);
  if (direct && current()) {direct.click();return 'started'}
  const more=scope.querySelector('button.sc-button-more:not(:disabled)');
  if (!more || !current()) return page?'unavailable':'open';
  const menus=()=>Array.from(doc.querySelectorAll('.dropdownMenu .moreActions'));
  const existing=new Set(menus());
  if ([...existing].some(el=>el.getClientRects().length)) return 'busy';
  more.click();
  const until=performance.now()+800;
  while (performance.now()<until && current()) {
    const menu=menus().find(m=>!existing.has(m));
    if (menu) {
      const file=control(menu);
      if (file) {file.click();return 'started'}
      if (menu.querySelector('button,a')) {
        more.click();
        return 'unavailable';
      }
    }
    await new Promise(resolve=>setTimeout(resolve,45));
  }
  return 'open';
}

function soundCloudPageControls({tab,output,active,evaluate,place,player,wake}) {
  const wc=tab.wc;
  let serial=0,timer,sample,transition=false,armed=false,checkQueue;
  let guard=false,gestureAt=-Infinity,nativePlaying=false,quietTimer,tidy,mutedHere=false;
  const valid=()=>!wc.isDestroyed() && !tab.pendingURL && mainSite.test(tab.url) && wc.getURL()===tab.url;
  const current=()=>active() && valid();
  const bar=(fn,...args)=>evaluate(wc,'globalThis.__prismCloudBar?.'+fn+'('+args.map(a=>JSON.stringify(a)).join(',')+')');
  function cancel() {
    serial++;
    clearTimeout(timer);
  }
  function unmute() {
    if (!mutedHere) return;
    mutedHere=false;
    if (!wc.isDestroyed()) wc.setAudioMuted?.(false);
  }
  function endGuard() {
    guard=false;
    clearTimeout(quietTimer);
    clearInterval(tidy);
    unmute();
  }
  function stop() {
    cancel();
    endGuard();
    armed=false;
    clearTimeout(checkQueue);
    clearTimeout(sample);
    tab.protectedAudio?.close();
  }
  wc.on('dom-ready',()=>{
    if (valid()) void evaluate(wc,call(watchNotices,playTarget.toString()+','+installSoundCloudBar.toString()));
  });
  wc.on('did-frame-finish-load',(_e,main)=>{
    if (!main && current() && tab.ok) void evaluate(wc,call(retryNestedOffline));
  });
  wc.once('destroyed',stop);
  // After a protected song fails, SoundCloud skips ahead on its own. It
  // can run through several more protected songs before one plays, which
  // takes longer than any fixed delay. While the helper plays this tab's
  // song, silence and pause every start the user did not ask for.
  function quiet() {
    const audio=tab.protectedAudio;
    if (!audio || !guard || !valid()) return false;
    if (wc.setAudioMuted && !wc.isAudioMuted?.()) {
      wc.setAudioMuted(true);
      mutedHere=true;
    }
    let attempt=0;
    clearTimeout(quietTimer);
    async function run() {
      if (tab.protectedAudio!==audio || !guard || !valid()) return;
      if (!nativePlaying) return unmute();
      // After three tries the tab stays muted until the helper closes.
      if (attempt++>=3) return;
      await evaluate(wc,call(pauseNative));
      quietTimer=setTimeout(run,400);
      quietTimer.unref();
    }
    // The tab is silent already. Give a pause that is under way a moment
    // to report, so the transport button is never pressed twice.
    quietTimer=setTimeout(run,250);
    quietTimer.unref();
    return true;
  }
  function nativeStarted() {
    nativePlaying=true;
    const audio=tab.protectedAudio;
    if (!audio) return inspectQueue();
    // A press on a waveform, queue row or tile just before this start
    // means the user picked something else on the page.
    if (!guard || performance.now()-gestureAt<2500) {
      endGuard();
      audio.close();
    } else quiet();
  }
  // Only watch for automatic handoffs in a queue started by a real
  // Play/Next gesture. Probe briefly around native media transitions.
  function inspectQueue() {
    if (!armed || !valid() || tab.protectedAudio) return;
    const generation=tab.generation;
    clearTimeout(checkQueue);
    async function check(attempt) {
      const live=()=>armed && valid() && !tab.protectedAudio && generation===tab.generation;
      if (!live()) return;
      const hit=await bar('takeFailure');
      if (!live()) return;
      if (hit?.protected && publicTrack(hit.url)) {
        cancel();
        await start(hit,serial,generation,true);
      } else if (attempt<9) {
        checkQueue=setTimeout(()=>check(attempt+1),attempt<4?180:750);
        checkQueue.unref();
      }
    }
    checkQueue=setTimeout(()=>check(0),100);
    checkQueue.unref();
  }
  wc.on('media-started-playing',nativeStarted);
  wc.on('media-paused',()=>{
    nativePlaying=false;
    if (tab.protectedAudio) unmute();
    inspectQueue();
  });
  // Electron reports the state on the event itself.
  wc.on('audio-state-changed',(event,state)=>{
    if ((state ?? event)?.audible && tab.protectedAudio && !mutedHere) nativeStarted();
  });

  async function advance(audio,direction,automatic=false) {
    if (transition || !valid() || tab.protectedAudio!==audio) return;
    transition=true;
    cancel();
    clearTimeout(sample);
    const id=serial, generation=tab.generation;
    try {
      if (!active()) tab.playback?.resume();
      const hit=await bar('step',direction,automatic);
      if (tab.protectedAudio!==audio) return;
      audio.close();
      tab.protectedAudio=null;
      endGuard();
      player?.forget(tab);
      if (serial===id && valid() && generation===tab.generation) {
        if (publicTrack(hit?.url)) await start(hit,id,generation,true);
        else {armed=true;inspectQueue()}
      }
    } finally {transition=false;}
  }
  async function refresh(audio) {
    if (!valid() || tab.protectedAudio!==audio || transition) return;
    const info=audio.confirmed ? audio.info : null;
    const result=await bar('update',audio.track,info);
    if (!valid() || tab.protectedAudio!==audio || transition) return;
    if (info && audio.place && audio.showWidget!==!result?.integrated) {
      audio.showWidget=!result?.integrated;
      place();
    }
    const command=result?.command;
    if (command && active()) {
      if (command.cmd==='next' || command.cmd==='previous') return advance(audio,command.cmd);
      if (['play','pause','volume','seek','mute'].includes(command.cmd))
        audio.control(command.cmd,command.value);
    }
    sample=setTimeout(()=>refresh(audio),active()?125:950);
    sample.unref();
  }

  async function start(hit,id,generation,continuation=false) {
    const live=()=>id===serial && tab.generation===generation && valid() && (active() || continuation);
    const existing=tab.protectedAudio;
    if (existing?.track===publicTrack(hit.url)) {
      existing.control(existing.info?.playing?'pause':'play');
      return;
    }
    existing?.close();
    // This request has a trusted foreground Play gesture or is the next
    // song in that same queue. A quiet native start still needs its stream.
    tab.playback?.soundCloudPlaying();
    armed=false;
    clearTimeout(checkQueue);
    async function check(attempt) {
      if (!live()) return;
      const failed=hit.protected || await evaluate(wc,call(protectedNotice));
      if (!live()) return;
      if (!failed) {
        if (attempt<24) {
          timer=setTimeout(()=>check(attempt+1),attempt<6?125:350);
          timer.unref();
        } else if (tab.playback) {
          armed=true;
          void bar('watchQueue');
        }
        return;
      }
      if (!await evaluate(wc,call(pauseSkipped)) || !live()) return;
      player?.forget(tab);
      const audio=output.open(tab,hit.url,hit.volume,event=>{
        if (tab.protectedAudio!==audio) return;
        if (event==='ended') {
          void advance(audio,'next',true);
        } else if (event==='closed') {
          endGuard();
          clearTimeout(sample);
          if (!transition && valid()) void bar('clear',audio.track);
          tab.protectedAudio=null;
          player?.forget(tab);
        } else if (event==='playing') {
          audio.confirmed=true;
          tab.playback?.soundCloudPlaying();
          if (live()) void evaluate(wc,call(dismissPlayedError));
          if (nativePlaying) quiet();
          clearInterval(tidy);
          tidy=setInterval(()=>{
            if (tab.protectedAudio===audio && valid()) void evaluate(wc,call(dismissSkipped));
          },1500);
          tidy.unref();
          wake?.();
        }
      });
      if (!audio) {
        void bar('clear',publicTrack(hit.url));
        return;
      }
      const control=audio.control.bind(audio);
      audio.control=(action,value)=>{
        if (action==='previous' || action==='next') {
          void advance(audio,action);
          return true;
        }
        const ok=control(action,value);
        if (ok && !active() && valid() && (action==='volume'||action==='mute')) {
          void bar('nativeControl',action,value);
        }
        return ok;
      };
      tab.protectedAudio=audio;
      guard=true;
      if (nativePlaying) quiet();
      place();
      clearTimeout(sample);
      sample=setTimeout(()=>refresh(audio),45);
      sample.unref();
    }
    await check(0);
  }

  async function press(input) {
    if (!current()) return;
    let point;
    if (input.type==='mouseDown' && input.button==='left' && Number.isFinite(input.x) && Number.isFinite(input.y)) {
      const zoom=wc.getZoomFactor?.() || 1;
      point={x:input.x/zoom,y:input.y/zoom};
    } else if (input.type==='keyDown' && !input.isAutoRepeat && !input.isComposing && !input.meta && !input.shift &&
        !input.control && !input.alt && [' ','Enter','MediaPlayPause'].includes(input.key)) {
      point=input.key==='Enter'?false:null;
    } else return;
    const generation=tab.generation;
    const hit=await evaluate(wc,call(playTarget,JSON.stringify(point)));
    if (generation!==tab.generation || !current() || hit?.bar) return;
    if (hit?.queue || hit?.native) gestureAt=performance.now();
    if (hit?.queue) {
      cancel();
      armed=true;
      inspectQueue();
      return;
    }
    if (!publicTrack(hit?.url)) {
      if (tab.protectedAudio) cancel();
      return;
    }
    cancel();
    await start(hit,serial,generation);
  }
  let busyUntil=0;
  async function download() {
    if (!current() || performance.now()<busyUntil) return;
    busyUntil=performance.now()+1600;
    const generation=tab.generation;
    const playing=tab.protectedAudio?.track || publicTrack(await evaluate(wc,
      "document.querySelector('.playbackSoundBadge__titleLink')?.href"));
    const path=playing || publicTrack(tab.url);
    if (!current() || generation!==tab.generation) return;
    if (!path) return 'Open or play a SoundCloud track first.';
    const result=await evaluate(wc,call(downloadTrack,JSON.stringify(path)));
    if (!current() || generation!==tab.generation || result==='started') return;
    if (result==='unavailable') return 'SoundCloud doesn’t offer a download for this track.';
    if (result==='busy') return 'Close the SoundCloud menu and try again.';
    return 'Open the track on SoundCloud to check downloads.';
  }
  return {press,stop,cancel,download};
}

module.exports={soundCloudPageControls,playTarget,protectedNotice,pauseNative,dismissSkipped,retryNestedOffline,downloadTrack};
