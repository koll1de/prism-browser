'use strict';

// A slow-picture edit stores two seconds of video for one second of sound.
// A high frame rate, a short song or a '120fps' caption alone is not evidence.
function timingFor(item, duration, loaded=new Set()) {
  const {video,music}=item || {};
  const precise=music?.preciseDuration;
  const seconds=Number(precise?.preciseVideoDuration || (music?.original && precise?.preciseDuration));
  if (!video || !Number.isFinite(Number(video.duration)) || !Number.isFinite(seconds) || seconds<1 || seconds>600 ||
      !Number.isFinite(duration) || Math.abs(duration-2*seconds)>Math.min(.4,Math.max(.18,duration*.003)) ||
      Math.abs(duration-Number(video.duration))>1.1) return null;
  const usable=address=>{
    if (typeof address!=='string' || address.length>8192) return false;
    const url=URL.parse(address);
    return url?.protocol==='https:' && !url.port && !url.username && !url.password &&
      /(^|\.)(tiktok\.com|tiktokcdn(?:-us|-eu)?\.com)$/i.test(url.hostname);
  };
  const variants=Array.isArray(video.bitrateInfo) ? video.bitrateInfo.slice(0,32) : [];
  const sources=variants.flatMap(v=>{
    const fps=Number(v?.BitrateFPS);
    const list=v?.PlayAddr?.UrlList;
    if (!Array.isArray(list) || !Number.isFinite(fps) || fps<=0 || fps>240) return [];
    return list.slice(0,3).filter(usable).map(url=>({url,fps}));
  }).sort((a,b)=>b.fps-a.fps);
  // The declared default can be stale. Prefer an actual high-frame-rate
  // rendition, then the identical source the player has already loaded.
  const ready=sources.filter(s=>loaded.has(s.url)).map(s=>s.url);
  const urls=[...sources.filter(s=>s.fps>=60).map(s=>s.url),...ready,video.playAddr,...sources.map(s=>s.url)];
  const choices=[...new Set(urls.filter(usable))].slice(0,3);
  return choices.length ? {seconds,choices} : null;
}

// This runs in Prism's isolated world. The site owns the only audio clock,
// controls and media session. Its original player stays visible until the
// muted picture is decoded and aligned. No media address goes to the shell.
function installSync(detect) {
  if (location.protocol!=='https:' || !/^(?:www\.|m\.)?tiktok\.com$/.test(location.host)) return;
  if (globalThis.__prismPicture) return globalThis.__prismPicture.scan();
  let active, timer, scheduled, previousScript, previousState, posts=new Map();
  const rejected=new WeakMap();
  const idFrom=path=>path?.match(/\/video\/(\d{10,24})(?:[/?#]|$)/)?.[1];
  function metadata() {
    const script=document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__');
    const state=document.getElementById('SIGI_STATE');
    if (script===previousScript && state===previousState) return;
    previousScript=script;
    previousState=state;
    posts=new Map();
    function parse(node) {
      const raw=node?.textContent;
      if (!raw || raw.length>8*1024*1024) return;
      try { return JSON.parse(raw); } catch { return; }
    }
    const add=item=>{
      if (item?.video && item.music && /^\d{10,24}$/.test(item.id)) posts.set(String(item.id),item);
    };
    const data=parse(script)?.__DEFAULT_SCOPE__;
    add(data?.['webapp.video-detail']?.itemInfo?.itemStruct);
    for (const feed of Object.values(data || {}).slice(0,48)) {
      if (Array.isArray(feed?.itemList)) feed.itemList.slice(0,80).forEach(add);
    }
    Object.values(parse(state)?.ItemModule || {}).slice(0,80).forEach(add);
  }
  function post(video) {
    const article=video.closest('article,[data-e2e="recommend-list-item-container"]');
    const link=article?.querySelector('a[href*="/video/"]');
    return posts.get(idFrom(link?.pathname) || idFrom(location.pathname));
  }
  function dispose() {
    if (!active) return;
    const {host,picture,events}=active;
    active=null;
    clearTimeout(timer);
    events.abort();
    picture.pause();
    picture.removeAttribute('src');
    picture.load();
    host.remove();
  }
  function scan() {
    clearTimeout(scheduled);
    scheduled=setTimeout(find,30);
  }
  function find() {
    metadata();
    if (active && (!active.video.isConnected || !active.host.isConnected || active.src!==active.video.currentSrc ||
        active.id!==post(active.video)?.id)) dispose();
    if (!posts.size || document.hidden) return;
    for (const video of Array.from(document.querySelectorAll('video')).slice(0,64)) {
      if (video.paused || video.ended || video.readyState<1 || !video.videoWidth || !video.currentSrc) continue;
      const item=post(video);
      if (!item || rejected.get(video)===video.currentSrc) continue;
      if (active?.video===video) return;
      const loaded=new Set(performance.getEntriesByType('resource').slice(-160)
        .filter(e=>e.responseStatus===200 || e.responseStatus===206).map(e=>e.name));
      const timing=detect(item,video.duration,loaded);
      if (!timing) continue;
      const box=video.getBoundingClientRect();
      if (box.width<96 || box.height<96 || box.bottom<1 || box.right<1 ||
          box.top>=innerHeight || box.left>=innerWidth) continue;
      dispose();
      start(video,item,timing);
      break;
    }
  }
  function start(video,item,{seconds,choices}) {
    const host=document.createElement('span');
    const picture=document.createElement('video');
    host.setAttribute('aria-hidden','true');
    host.inert=true;
    host.style.cssText='display:block;position:absolute;overflow:hidden;pointer-events:none;visibility:hidden';
    picture.style.cssText='display:block;width:100%;height:100%;pointer-events:none';
    picture.disablePictureInPicture=video.disablePictureInPicture;
    picture.playsInline=true;
    picture.muted=true;
    picture.volume=0;
    picture.preload='auto';
    host.attachShadow({mode:'closed'}).append(picture);
    const popped=()=>picture.getRootNode().pictureInPictureElement===picture;
    video.after(host);
    const events=new AbortController();
    const props={signal:events.signal};
    const caption=typeof item.desc==='string' ? item.desc.slice(0,160).split(/\s*#/,1)[0].trim() : '';
    const creator=typeof item.author?.uniqueId==='string' ? '@'+item.author.uniqueId.slice(0,50) : '';
    const session=active={id:item.id,video,host,picture,events,seconds,src:video.currentSrc,
      ready:false,caption,creator};
    function place() {
      const style=getComputedStyle(video);
      const px=n=>n+'px';
      Object.assign(host.style,{width:px(video.offsetWidth),height:px(video.offsetHeight),
        top:px(video.offsetTop),left:px(video.offsetLeft),borderRadius:style.borderRadius,
        transform:style.transform,transformOrigin:style.transformOrigin,zIndex:style.zIndex});
      picture.style.objectFit=style.objectFit;
      picture.style.objectPosition=style.objectPosition;
    }
    const observer=new ResizeObserver(place);
    observer.observe(video);
    events.signal.addEventListener('abort',()=>observer.disconnect(),{once:true});
    place();
    let pending=false, source=0, cookies=true, waiting=false, lastSeek=-Infinity, trim=0, parked=false;
    function next() {
      if (active!==session) return;
      session.ready=false;
      host.style.visibility='hidden';
      if (source>=choices.length) {
        rejected.set(video,session.src);
        return dispose();
      }
      // TikTok's own hosts refuse the file without its cookies. Its CDN can
      // refuse a request that has them. Try both before the next address.
      picture.crossOrigin=cookies ? 'use-credentials' : 'anonymous';
      picture.src=choices[source];
      if (!cookies) source++;
      cookies=!cookies;
    }
    function sync() {
      if (active!==session) return;
      clearTimeout(timer);
      if (!video.isConnected || !host.isConnected || video.currentSrc!==session.src ||
          post(video)?.id!==session.id || video.ended) {
        dispose();
        return scan();
      }
      const hidden=document.hidden && !popped();
      if (hidden) {
        // Keep the site's audio clock, but don't seek or play a decoder with
        // no visible output. The watchdog still catches discarded posts.
        parked=true;
        if (!picture.paused) picture.pause();
      }
      if (!video.paused) {
        const remaining=(seconds-video.currentTime)*1000/(video.playbackRate || 1);
        timer=setTimeout(sync,Math.max(12,Math.min(hidden ? 1000 : 90,remaining)));
      }
      if (session.ready && !video.seeking && video.currentTime>=seconds && !video.paused) {
        // Honor the site's own looping or end-of-post behavior without
        // playing through the silent second half of a stretched edit.
        video.currentTime=video.loop ? 0 : video.duration;
        return;
      }
      if (hidden || picture.readyState<1 || !Number.isFinite(picture.duration)) return;
      if (Math.abs(picture.duration-2*seconds)>.45) return next();
      const target=Math.min(Math.max(0,picture.duration-.001),2*video.currentTime);
      const error=Math.abs(target-picture.currentTime);
      // Starting a decoder or seeking takes time. Repeated small seeks here
      // make it decode the same GOP over and over without presenting frames.
      const now=performance.now();
      const jump=parked || video.paused || video.seeking || error>.65;
      if (!picture.seeking) parked=false;
      if (!picture.seeking && (jump ? error>.022 : error>.25 && now-lastSeek>700)) {
        lastSeek=now;
        trim=0;
        picture.currentTime=video.paused || video.seeking ? target : Math.min(picture.duration,target+.085);
      }
      if (video.paused || video.seeking || waiting || video.readyState<3) {
        if (!picture.paused) picture.pause();
        return;
      }
      // Take up decoder latency gently, without skipping frames or ever
      // changing the sound rate. Use a dead band to avoid chasing jitter.
      if (!picture.seeking && !picture.paused && now-lastSeek>320) {
        const distance=target-picture.currentTime;
        if (error>.074) trim=Math.sign(distance)*.045;
        else if (error<.028 || Math.sign(distance)!==Math.sign(trim)) trim=0;
      } else trim=0;
      const speed=Math.min(16,2*video.playbackRate*(1+trim));
      if (picture.playbackRate!==speed) picture.playbackRate=speed;
      if (picture.paused && !pending && target<picture.duration-.01) {
        pending=true;
        picture.play().catch(e=>{if(e.name!=='AbortError')next();}).finally(()=>{pending=false;});
      }
      if (picture.readyState>=2 && !picture.seeking && error<.22) {
        session.ready=true;
        host.style.visibility='visible';
      }
    }
    for (const type of ['playing','pause','seeking','seeked','waiting','ratechange','ended','emptied']) {
      video.addEventListener(type,()=>{
        if (type==='waiting') waiting=true;
        if (type==='playing' || type==='seeked') waiting=false;
        sync();
      },props);
    }
    // The floating picture uses the corrected decoder, but play/pause still
    // belongs to the site's original audio clock.
    picture.addEventListener('pause',()=>{
      if (popped() && !picture.ended && !waiting && !video.seeking && video.readyState>=3 && !video.paused) video.pause();
    },props);
    picture.addEventListener('play',()=>{
      if (popped() && video.paused && !video.ended) video.play().catch(sync);
    },props);
    for (const type of ['loadeddata','canplay','seeked','enterpictureinpicture','leavepictureinpicture']) {
      picture.addEventListener(type,sync,props);
    }
    picture.addEventListener('error',next,props);
    document.addEventListener('visibilitychange',sync,props);
    next();
    sync();
  }
  globalThis.__prismPicture={scan,get current(){return active?.ready ? active : null;}};
  for (const type of ['playing','loadeddata','durationchange','emptied']) {
    document.addEventListener(type,e=>{if(e.target instanceof HTMLVideoElement)scan();},true);
  }
  document.addEventListener('visibilitychange',scan);
  addEventListener('pagehide',()=>{clearTimeout(scheduled);dispose();});
  addEventListener('pageshow',scan);
  scan();
}
const tiktokSync='('+installSync.toString()+')('+timingFor.toString()+')';
module.exports={timingFor,tiktokSync};
