'use strict';

// This function runs only in Prism's isolated world in the SoundCloud tab.
// Keep the site's controls, layout and event handlers in place. The widget
// owns the clock for a failed track, never the paused song SC skipped to.
function installSoundCloudBar() {
  // An absent row must never select the first matching control elsewhere
  // on the page, especially when a virtualized tile has scrolled away.
  function one(sel,root) {return (arguments.length===1 ? document : root)?.querySelector(sel)}
  const own=globalThis;
  const rows='.sound,.soundBadge,.playableTile,.trackItem,.chartTrack,.queueItemView,.fullHero,.audible';
  const titles='a.soundTitle__title[href],a.soundBadge__title[href],a.trackItem__trackTitle[href],'+
    'a.playableTile__mainHeading[href],.queueItemView__title a[href],a[itemprop="url"][href],a.sound__coverArt[href]';
  const badge='.playbackSoundBadge__titleLink';
  const play='.playButton,.sc-button-play,.queueItemView__playButton';
  const alertSelector='.drmLicenseError[role=alert]';
  let pending=null, active=null, action=null, dragging=null, follow=null, previous=null;
  const disabled=new WeakSet();
  const firstSeen=new WeakMap();
  const valid=link=>{
    const url=link && URL.parse(link.href);
    if (!url || !['https://soundcloud.com','https://www.soundcloud.com'].includes(url.origin) ||
        url.username || url.password || [...url.searchParams.keys()].some(k=>/token|secret|private|pass|auth|code/i.test(k))) return null;
    const path=url.pathname.replace(/^\/n\//,'/').replace(/\/$/,'');
    return /^\/?[\w-]{1,120}\/[\w-]{1,240}$/.test(path) ? '/'+path.replace(/^\//,'') : null;
  };
  const pathOf=row=>row?.matches('.fullHero') ? valid(row.ownerDocument.location) : valid(one(titles,row));
  function docs() {
    const list=[document];
    for (const frame of document.querySelectorAll('iframe')) {
      const d=frame.contentDocument;
      if (d && d.location.origin===location.origin && d.location.pathname.startsWith('/n/')) list.push(d);
    }
    return list;
  }
  function find(path) {
    for (const doc of docs()) {
      if (valid(doc.location)===path && one('.fullHero',doc)) return one('.fullHero',doc);
      // The path has been restricted to two slug components.
      for (const link of doc.querySelectorAll('a[href="/n'+path+'"],a[href="'+path+'"],a[href="https://soundcloud.com'+path+'"]')) {
        const row=link.closest(rows);
        if (row && pathOf(row)===path) return row;
      }
    }
  }
  const time=t=>Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');
  const nativeVolume=()=>{
    if (one('.volume.muted,.volume.m-muted')) return 0;
    const v=one('.volume__sliderWrapper[aria-valuenow]');
    return v ? Number(v.getAttribute('aria-valuenow'))/Number(v.getAttribute('aria-valuemax')||1) : .6;
  };
  function nativeStatus() {
    if (active) return null;
    const slider=one('.playbackTimeline__progressWrapper');
    const path=nativePath();
    if (!slider || !path) return null;
    const duration=Number(slider.getAttribute('aria-valuemax'));
    const position=Number(slider.getAttribute('aria-valuenow'));
    const volume=nativeVolume();
    return {path,duration,position,volume,muted:volume===0,
      adjustable:!!one('.volume__sliderBackground') && Number.isFinite(volume)};
  }
  // SoundCloud uses div sliders with mouse handlers, not range inputs.
  // Send only a validated Home request to the actual transport controls.
  function nativeControl(cmd,value) {
    if (cmd==='mute') {
      const b=one('button.volume__button');
      if (!b || b.disabled) return false;
      b.click();
      return true;
    }
    if (!Number.isFinite(value) || value<0 || value>1 || !['seek','volume'].includes(cmd)) return false;
    const vertical=cmd==='volume';
    const el=one(vertical?'.volume__sliderBackground':'.playbackTimeline__progressWrapper');
    if (!el || el.closest('form')) return false;
    const r=el.getBoundingClientRect();
    if (!(r.width>0 && r.height>0)) return false;
    // The volume handle is centered one rail-width below the track.
    const x=r.left+r.width*(vertical?.5:value);
    const y=vertical ? r.bottom-r.height*value+Math.min(4,r.width) : r.top+r.height/2;
    for (const type of ['mousedown','mousemove','mouseup']) {
      el.dispatchEvent(new MouseEvent(type,{bubbles:true,cancelable:true,button:0,
        buttons:type==='mouseup'?0:1,view:window,clientX:Math.round(x),clientY:Math.round(y)}));
    }
    return true;
  }
  function details(path,root) {
    if (!root) return {path};
    const title=one('.playbackSoundBadge__titleLink,.soundTitle__title,.soundBadge__title,.trackItem__trackTitle,.playableTile__mainHeading,.queueItemView__title a',root);
    const artist=one('.playbackSoundBadge__lightLink,a.soundTitle__username,.soundTitle__username a,.soundBadge__username a,a.soundBadge__username,.trackItem__username,.queueItemView__username,.playableTile__username a,a.playableTile__usernameHeading',root);
    const art=one('.image__full,[style*="background-image"]',root)?.style.backgroundImage;
    return {path, title:(title?.title||title?.textContent||'').trim().slice(0,180),
      artist:(artist?.title||artist?.textContent||'').trim().slice(0,100),
      user:/^\/[\w-]+\/?$/.test(artist?.pathname)?artist.pathname:null,
      art:/^url\("https:\/\/[a-z0-9-]+\.sndcdn\.com\/[^"\\\s]+"\)$/i.test(art)?art:null,
      liked:!!one('.sc-button-like.sc-button-selected,.sc-button-like[aria-pressed=true]',root)};
  }
  function adjacent(row,dir) {
    const item=row?.closest('li,.queue__itemWrapper,.collection__item,.soundBadgeList__item,.tileGallery__sliderPanelSlide') || row;
    let sibling=item;
    for (let i=0;i<5;++i) {
      sibling=dir>0 ? sibling?.nextElementSibling : sibling?.previousElementSibling;
      if (!sibling) break;
      const r=sibling.matches(rows)?sibling:one(rows,sibling);
      const path=pathOf(r);
      if (path) return path;
    }
  }

  // Revert only our own values. A site update that happened in between
  // (including a re-render while switching tracks) takes precedence.
  const edits=new Map();
  function patch(el,key,value) {
    if (!el) return;
    let props=edits.get(el);
    if (!props) edits.set(el,props=new Map());
    const text=key==='text', style=key.startsWith('style.'), token=key.startsWith('class.');
    const name=key.slice(6);
    const read=()=>text?el.textContent:style?el.style[name]:token?el.classList.contains(name):el.getAttribute(key);
    const write=v=>{
      if (text) el.textContent=v;
      else if (style) el.style[name]=v;
      else if (token) el.classList.toggle(name,v);
      else if (v===null) el.removeAttribute(key);
      else el.setAttribute(key,v);
    };
    const now=read(), prev=props.get(key);
    if (now===value) return;
    const original=prev && prev.value===now ? prev.original : now;
    props.set(key,{original,value,restore:()=>{if (read()===value) write(original)}});
    write(value);
  }
  function restore() {
    for (const [el,props] of edits) if (el.isConnected) for (const change of props.values()) change.restore();
    edits.clear();
    dragging=null;
    action=null;
  }
  function queue(cmd,value) {
    if (active) action={cmd,value};
  }
  function prepare(url,button,notices) {
    const path=valid(URL.parse(url));
    if (!path || active?.path===path) return;
    release(pending);
    const row=button?.closest(rows);
    pending={path,original:row && new WeakRef(row),meta:details(path,row),
      prev:adjacent(row,-1),next:adjacent(row,1),
      before:notices||new WeakSet(document.querySelectorAll(alertSelector)),
      warnings:new Map(),skips:[],until:performance.now()+8500};
    follow=null;
    observe();
  }
  function nativePath() {
    const link=one(badge);
    const projected=edits.get(link)?.get('href');
    return projected && link.getAttribute('href')===projected.value ?
      valid(URL.parse(projected.original,location.href)) : valid(link);
  }
  function observe() {
    for (const n of document.querySelectorAll(alertSelector)) {
      if (!firstSeen.has(n)) firstSeen.set(n,performance.now());
    }
    if (follow && !active) recordNative();
    const s=pending;
    if (!s || performance.now()>s.until) return;
    const path=nativePath();
    if (path===s.path && !active) {
      const d=details(path,one('.playbackSoundBadge'));
      if (d.title) {
        for (const [k,v] of Object.entries(d)) if (v) s.meta[k]=v;
        s.seen=true;
      }
    }
    for (const n of document.querySelectorAll(alertSelector)) {
      if (s.before.has(n) || s.warnings.has(n) || s.warnings.size>=16) continue;
      // The first skip can fail before the site updates its badge. Keep
      // only this short burst, then require a match to the selected song.
      if (s.held && performance.now()>s.burst && !matched(n,s)) continue;
      rememberWarning(s,n);
    }
    if (path && path!==s.path && (s.seen || s.warnings.size) && s.skips.length<12 &&
        !s.skips.includes(path)) s.skips.push(path);
  }
  function matched(n,s) {
    const title=one('.drmLicenseError__track',n)?.textContent?.trim().toLowerCase();
    const label=s.meta.title?.toLowerCase();
    return !!(title && label && (title===label || title.endsWith(' - '+label)));
  }
  // The page can move on from an ordinary song without another mouse
  // press. Keep only the most recent badge changes in this document.
  // Require a title match before attributing a new license failure.
  function watchQueue() {
    if (active) return;
    follow={recent:[],before:new WeakSet(document.querySelectorAll(alertSelector))};
    recordNative();
  }
  function recordNative() {
    const path=nativePath();
    if (!path || follow.failed) return;
    if (follow.recent.at(-1)?.path!==path) {
      follow.recent.push({path,meta:details(path,one('.playbackSoundBadge'))});
      if (follow.recent.length>6) follow.recent.shift();
    }
    for (const n of document.querySelectorAll(alertSelector)) {
      if (follow.before.has(n)) continue;
      const failed=follow.recent.findLast(r=>matched(n,r));
      if (failed) {
        follow.failed=failed;
        return;
      }
    }
  }
  function takeFailure() {
    if (!follow?.failed || active) return;
    const {failed,before}=follow;
    const row=find(failed.path);
    const button=one(play,row)||one('.playControls__play');
    if (!button) return;
    const url='https://soundcloud.com'+failed.path;
    prepare(url,button,before);
    pending.meta=failed.meta;
    own.__prismCloudClick={button:new WeakRef(button),notices:before};
    return {url,volume:nativeVolume(),protected:true};
  }
  function hold() {
    if (!pending) return;
    observe();
    const s=pending;
    follow=null;
    s.until=performance.now()+4500;
    s.burst=performance.now()+1200;
    const notices=[...document.querySelectorAll(alertSelector)];
    const selected=notices.find(n=>matched(n,s));
    for (const n of notices) {
      // On a track page automatic playback can fail before the listener
      // gets to the button. Associate only the same notification burst.
      if (matched(n,s) || (selected && n.parentElement===selected.parentElement &&
          Math.abs(firstSeen.get(n)-firstSeen.get(selected))<750)) rememberWarning(s,n);
    }
    const row=s.original?.deref();
    if (row) disabled.add(row);
    s.held=true;
    // Keep SoundCloud's real error available until the first advancing
    // sample. If the public player fails, restore it instead of claiming
    // success or hiding the failure.
    for (const n of s.warnings.keys()) n.style.display='none';
    // Keep Next and Previous responsive while WebView2 starts. Show the
    // requested track immediately but never invent progress or duration.
    if (active!==s) {
      restore();
      active=s;
      s.level=nativeVolume();
      s.info={playing:true,position:0,duration:0,volume:s.level,muted:s.level===0};
      s.loading=true;
      render(s);
    }
  }
  function rememberWarning(s,n) {
    if (!s.warnings.has(n)) s.warnings.set(n,n.style.display);
    if (s.held) n.style.display='none';
  }
  function release(s) {
    if (!s) return;
    for (const [n,display] of s.warnings) {
      if (n.isConnected && n.style.display==='none') n.style.display=display;
    }
    s.warnings.clear();
  }
  function dismiss(s) {
    for (const n of s.warnings.keys()) {
      if (!n.isConnected || !n.matches(alertSelector)) continue;
      s.before.add(n);
      one('.gritter-close',n)?.click();
      if (n.isConnected) n.style.display='none';
    }
    s.warnings.clear();
  }

  function buttonState(b,playing,main=false) {
    if (!b) return;
    patch(b,'class.sc-button-disabled',false);
    patch(b,'class.playing',playing);
    patch(b,'aria-disabled',null);
    const verb=(playing?'Pause':'Play')+(main?' current':'');
    patch(b,'title',verb);
    patch(b,'aria-label',verb);
    patch(one('.sc-button-label',b),'text',verb);
    // The compact and full-size controls can reuse different SVG viewports.
    // Swap the coordinate system with the glyph, leaving the button's CSS
    // size alone. Both attributes are restored when the site takes over.
    const path=one('svg path',b);
    if (!path) return;
    patch(path.ownerSVGElement,'viewBox','0 0 24 24');
    const bar='h4q.5 0 .5 .5v15q0 .5-.5 .5h-4q-.5 0-.5-.5v-15q0-.5 .5-.5z';
    patch(path,'d',playing?'M5.5 4'+bar+'M14.5 4'+bar:'M7.5 6q0-1.5 1.25-.75l9.8 6.1q1 .65 0 1.3l-9.8 6.1q-1.25 .75-1.25-.75z');
  }
  function progress(value) {
    const t=one('.playbackTimeline'), total=active.info.duration;
    const pos=Math.max(0,Math.min(value,total));
    const pct=(total?100*pos/total:0).toFixed(3)+'%';
    for (const [k,v] of [['timePassed',pos],['duration',total]]) {
      const field=one('.playbackTimeline__'+k,t);
      patch(one('[aria-hidden=true]',field),'text',time(v));
      patch(one('.sc-visuallyhidden',field),'text',(k==='duration'?'Duration: ':'Current time: ')+time(v));
    }
    const slider=one('.playbackTimeline__progressWrapper',t);
    patch(slider,'aria-valuemax',String(total));
    patch(slider,'aria-valuenow',String(pos));
    patch(slider,'aria-valuetext',time(pos)+' / '+time(total));
    patch(one('.playbackTimeline__progressBar',t),'style.width',pct);
    patch(one('.playbackTimeline__progressHandle',t),'style.left',pct);
  }
  function render(s) {
    const {info,meta,path}=s;
    const link=one(badge), control=one('.playControls__play');
    if (!link || !control || !one('.playbackTimeline')) return false;
    const title=meta.title||info.title||path.split('/')[2], artist=meta.artist||info.artist||path.split('/')[1];
    const user=meta.user||'/'+path.split('/')[1];
    const artistLink=one('.playbackSoundBadge__lightLink');
    const bar=one('.playControls');
    patch(bar,'class.m-visible',true);
    patch(bar,'aria-busy',s.loading?'true':null);
    patch(link,'href',path);
    patch(link,'title',title);
    patch(one('[aria-hidden=true]',link),'text',title);
    patch(one('.sc-visuallyhidden',link),'text','Current track: '+title);
    patch(artistLink,'href',user);
    patch(artistLink,'title',artist);
    patch(artistLink,'text',artist);
    const cover=one('.playbackSoundBadge__avatar');
    patch(cover,'href',path);
    const art=one('.image__full',cover);
    patch(art,'aria-label',title);
    patch(art,'style.backgroundImage',meta.art||'none');
    patch(one('.playbackSoundBadge'),'class.paused',!info.playing);
    buttonState(control,info.playing,true);
    if (!dragging) progress(info.position);
    let row=s.original?.deref();
    if (!row?.isConnected || pathOf(row)!==path) {
      row=find(path);
      s.original=row ? new WeakRef(row) : null;
    }
    if (row && !row.matches('.queueItemView')) {
      buttonState(one(play,row),info.playing);
      patch(one('.waveform__disabledMessageContainer',row),'style.display','none');
    }
    const like=one('.playbackSoundBadge__like');
    const local=one('.sc-button-like',row) || (valid(document.location)===path && one('.listenEngagement .sc-button-like'));
    if (like) {
      const liked=local?local.matches('.sc-button-selected,[aria-pressed=true]'):!!meta.liked;
      patch(like,'class.sc-button-selected',liked);
      patch(like,'title',liked?'Unlike':'Like');
      patch(like,'aria-label',liked?'Unlike':'Like');
    }
    for (const item of document.querySelectorAll('.queueItemView')) {
      const mine=pathOf(item)===path;
      if (mine || item.matches('.m-active,.m-playing')) {
        patch(item,'class.m-active',mine);
        patch(item,'class.m-playing',mine && info.playing);
        if (mine) patch(item,'class.m-dimmed',false);
      }
    }
    for (const el of edits.keys()) if (!el.isConnected) edits.delete(el);
    return bar?.getBoundingClientRect().width>0;
  }
  function clear(path) {
    if (path && path!==active?.path && path!==pending?.path) return;
    if (active && (!path || path===active.path)) {
      restore();
      active=null;
    }
    if (!path || path===pending?.path) {
      release(pending);
      pending=null;
    }
  }
  function update(path,info) {
    if (!pending || pending.path!==path || (!info && active!==pending)) return null;
    if (active!==pending) {
      restore();
      active=pending;
      active.level=nativeVolume();
    }
    const s=active;
    if (info) {
      s.info=info;
      s.loading=false;
    }
    if (action?.cmd==='pause' || action?.cmd==='play') s.info.playing=action.cmd==='play';
    observe();
    if (!s.loading) dismiss(s);
    // Leave the native volume control and the user's normal volume
    // preference intact. A change here should also reach the widget.
    const level=nativeVolume();
    if (level!==s.level && Number.isFinite(level) && level>=0 && level<=1) {
      s.level=level;
      if (!action) queue('volume',level);
    }
    const integrated=render(s);
    if (s.loading && action?.cmd!=='next' && action?.cmd!=='previous') return {integrated};
    const command=action;
    action=null;
    return {integrated,command};
  }
  function ownButton(el) {
    if (!active || !el) return false;
    if (el.closest('.playControls__play,.playControls__prev,.playControls__next,.playbackTimeline__progressWrapper')) return true;
    const row=el.closest(rows);
    return !!(row && pathOf(row)===active.path && el.closest(play+',.soundTitle__playButton,.soundBadge__playButton,.waveform'));
  }
  const editing=el=>el?.closest('input,textarea,select,form,[contenteditable]:not([contenteditable=false]),.modal,[role=dialog]');
  function toggle() {
    // A second click can arrive before the first widget sample. Reflect the
    // requested state immediately, then reconcile against the next sample.
    active.info.playing=!active.info.playing;
    queue(active.info.playing?'play':'pause');
    buttonState(one('.playControls__play'),active.info.playing,true);
  }
  function stop(event) {event.preventDefault();event.stopImmediatePropagation()}
  function click(event) {
    if (!active || !event.isTrusted || event.button!==0) return;
    const el=event.target;
    if (el.closest('.playbackSoundBadge__like,.playbackSoundBadge__follow')) {
      // The site's original badge can belong to a different song. Never
      // let it like or follow that one on behalf of the listener.
      stop(event);
      const like=!!el.closest('.playbackSoundBadge__like');
      const selector=like?'.sc-button-like':'.sc-button-follow';
      const row=find(active.path);
      const local=one(selector,row) || (valid(document.location)===active.path &&
        one((like?'.listenEngagement ':'.listenArtistInfo ')+selector));
      if (local?.matches('button') && !local.disabled) local.click();
      else one(like?badge:'.playbackSoundBadge__lightLink')?.click();
      return;
    }
    if (!ownButton(el)) return;
    stop(event);
    if (el.closest('.playControls__prev')) queue('previous');
    else if (el.closest('.playControls__next')) queue('next');
    else if (!el.closest('.playbackTimeline__progressWrapper,.waveform')) toggle();
  }
  function scrub(event) {
    const r=dragging.getBoundingClientRect();
    const f=Math.min(1,Math.max(0,(event.clientX-r.left)/Math.max(1,r.width)));
    progress(f*active.info.duration);
    return f;
  }
  function pointer(event) {
    if (!active || !event.isTrusted) return;
    const el=event.target;
    if (event.type==='pointerdown') {
      if (event.button!==0 || !ownButton(el)) return;
      const slider=el.closest('.playbackTimeline__progressWrapper,.waveform');
      if (!slider) return;
      stop(event);
      dragging=slider;
      slider.setPointerCapture?.(event.pointerId);
      scrub(event);
    } else if (dragging) {
      stop(event);
      if (event.type==='pointerup') queue('seek',scrub(event));
      if (event.type==='pointermove') scrub(event);
      else dragging=null;
    }
  }
  function key(event) {
    if (!active || !event.isTrusted || event.isComposing || event.altKey || event.ctrlKey || event.metaKey ||
        editing(event.target) || one('.modal[role=dialog]')) return;
    if ((event.key===' ' || event.key==='MediaPlayPause') && !event.target.closest('button,a,[role=button]')) {
      stop(event);
      if (!event.repeat) toggle();
    } else if (event.key==='MediaTrackNext' || event.key==='MediaTrackPrevious' ||
        ['ArrowLeft','ArrowRight'].includes(event.key) && !event.target.closest('[role=slider]')) {
      stop(event);
      const dir=event.key==='ArrowRight'||event.key==='MediaTrackNext'?1:-1;
      if (event.shiftKey || event.key.startsWith('Media')) queue(dir===1?'next':'previous');
      else queue('seek',Math.min(1,Math.max(0,(active.info.position+dir*5)/(active.info.duration||1))));
    }
  }
  const bound=new WeakSet();
  function bind(doc) {
    if (bound.has(doc)) return;
    bound.add(doc);
    for (const type of ['pointerdown','pointermove','pointerup','pointercancel']) doc.addEventListener(type,pointer,true);
    doc.addEventListener('mousedown',e=>{
      if (active && e.isTrusted && ownButton(e.target) && e.target.closest('.playbackTimeline__progressWrapper,.waveform')) stop(e);
    },true);
    doc.addEventListener('click',click,true);
    doc.addEventListener('keydown',key,true);
  }

  // Hand the queue back to SoundCloud. Prefer the actual next row,
  // including a row it already skipped during the failed license call.
  function step(direction,automatic) {
    const s=active;
    if (!s) return null;
    const native=nativePath();
    const row=s.original?.deref();
    const next=direction==='next';
    const repeat=one('.repeatControl')?.matches('.m-one,.m-single,.m-repeat-one,.m-repeatOne');
    const shuffled=one('.shuffleControl')?.matches('.m-shuffling,.m-active,[aria-pressed=true]');
    const adjacentPath=next ? s.next : s.prev;
    let path=automatic && repeat ? s.path :
      next ? (!shuffled && adjacentPath) || s.skips[0] || (native!==s.path && native) :
        adjacentPath || previous;
    if (!path && row) path=adjacent(row,next?1:-1);
    const level=s.info.muted?0:s.info.volume;
    if (path===s.path && !repeat) path=null;
    clear();
    const button=one('.playControls__play');
    const nextRow=path && find(path);
    const playButton=nextRow && one(play,nextRow);
    const alreadyFailed=path && (path===s.path || disabled.has(nextRow) ||
      s.skips.includes(path) && (path!==native || playButton?.matches('.sc-button-disabled')));
    previous=next?s.path:null;
    if (path && (alreadyFailed || path===native || playButton || s.skips.includes(path))) {
      const currentButton=playButton || button;
      if (!currentButton) return null;
      const notices=new WeakSet(document.querySelectorAll(alertSelector));
      const url='https://soundcloud.com'+path;
      prepare(url,currentButton,notices);
      own.__prismCloudClick={button:new WeakRef(currentButton),notices};
      if (next && pending) pending.prev=s.path;
      if (!next && pending) pending.next=s.path;
      const external=!!(alreadyFailed || (path!==native && !playButton));
      if (!external) {
        const node=path===native?button:playButton;
        if (node?.matches('button.playControl,button.playButton,.queueItemView__playButton')) node.click();
        else if (node?.matches('a.playButton[role=button]') &&
            (valid(node)===path || !node.getAttribute('href') || node.getAttribute('href')==='#')) node.click();
        else return null;
      }
      return {url,volume:level,protected:external};
    }
    watchQueue();
    one(next?'.playControls__next':'.playControls__prev')?.click();
    return null;
  }

  return {prepare,bind,observe,hold,update,clear,step,ownButton,nativePath,watchQueue,takeFailure,
    active:()=>!!active,known:b=>disabled.has(b.closest(rows)),
    find, pathOf, valid, nativeStatus, nativeControl};
}

module.exports={installSoundCloudBar};
