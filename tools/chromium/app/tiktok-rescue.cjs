'use strict';

// The file address in a post's own data, or null. Only TikTok's HTTPS hosts.
function rescueSource(item, id) {
  if (!item?.video || String(item.id)!==id) return null;
  const list=item.video.PlayAddrStruct?.UrlList;
  for (const address of [item.video.playAddr,...(Array.isArray(list) ? list.slice(0,4) : [])]) {
    if (typeof address!=='string' || address.length>8192) continue;
    const url=URL.parse(address);
    if (url?.protocol==='https:' && !url.port && !url.username && !url.password &&
        /(^|\.)(tiktok\.com|tiktokcdn(?:-us|-eu)?\.com)$/i.test(url.hostname)) return address;
  }
  return null;
}

// Some edits are saved with the file's index at the very end. TikTok's own
// web player misreads them, in every browser, and shows "We're having trouble
// playing this video". Chromium plays the same file directly. This runs in
// Prism's isolated world and only acts once that error box is on the page.
function installRescue(source) {
  if (location.protocol!=='https:' || !/^(?:www\.|m\.)?tiktok\.com$/.test(location.host)) return;
  if (globalThis.__prismRescue) return globalThis.__prismRescue.scan();
  const BOX='[class*="DivPlayerErrorPlaceHolder"]';
  const done=new WeakMap(); // error box -> post it belongs to
  let timer, muted=false;
  const idFrom=path=>path?.match(/\/video\/(\d{10,24})(?:[/?#]|$)/)?.[1];
  function address(box) {
    const article=box.closest('article,[data-e2e="recommend-list-item-container"]');
    const path=article?.querySelector('a[href*="/video/"]')?.pathname;
    if (idFrom(path)) return path;
    // A feed can hold several posts. The page address names only one of them.
    return document.querySelectorAll(BOX).length===1 && idFrom(location.pathname) ? location.pathname : null;
  }
  function read(page,id) {
    try {
      const data=JSON.parse(page.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__').textContent);
      return source(data.__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct,id);
    } catch { return null; }
  }
  // Posts opened from a feed or profile are not in this page's data. Ask
  // TikTok for the post's own page, the same request a reload would make.
  async function load(path,id) {
    const reply=await fetch('https://'+location.host+path,{credentials:'include'});
    if (!reply.ok) return null;
    return read(new DOMParser().parseFromString(await reply.text(),'text/html'),id);
  }
  async function rescue(box) {
    const path=address(box), id=idFrom(path);
    if (!id || done.get(box)===id) return;
    done.set(box,id);
    box.querySelector('video[data-prism-rescue]')?.remove();
    const fresh=()=>load(path,id).catch(()=>null);
    let src=read(document,id), refreshed=!src;
    if (!src) src=await fresh();
    if (!src || !box.isConnected || done.get(box)!==id) return;
    const video=document.createElement('video');
    video.dataset.prismRescue='';
    video.controls=video.loop=video.playsInline=true;
    video.preload='auto';
    video.muted=muted;
    video.style.cssText='position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;z-index:2';
    if (getComputedStyle(box).position==='static') box.style.position='relative';
    const play=()=>video.play().catch(error=>{
      // Sound needs a click on the page first. Start silently until then.
      if (error.name==='NotAllowedError' && !video.muted) { video.muted=true; video.play().catch(()=>{}); }
    });
    // Leave posts that scrolled away silent, and stop when the box goes.
    const seen=new IntersectionObserver(([entry])=>{
      if (!box.isConnected) { seen.disconnect(); video.pause(); return; }
      if (entry.intersectionRatio>=.5) play(); else video.pause();
    },{threshold:[0,.5]});
    video.addEventListener('error',async()=>{
      // Addresses expire. Get a new one once, then show TikTok's message.
      if (!refreshed) {
        refreshed=true;
        const next=await fresh();
        if (next && video.isConnected) { video.src=next; play(); return; }
      }
      seen.disconnect();
      video.remove();
    });
    video.src=src;
    box.append(video);
    seen.observe(video);
  }
  function find() {
    timer=undefined;
    for (const box of Array.from(document.querySelectorAll(BOX)).slice(0,8)) void rescue(box);
  }
  function scan() { timer??=setTimeout(find,250); }
  globalThis.__prismRescue={scan};
  // Follow the sound setting the user last chose in TikTok's player.
  document.addEventListener('volumechange',event=>{
    if (event.target instanceof HTMLVideoElement && !event.target.closest('[inert]')) muted=event.target.muted;
  },true);
  new MutationObserver(scan).observe(document.documentElement,{childList:true,subtree:true});
  scan();
}
const tiktokRescue='('+installRescue.toString()+')('+rescueSource.toString()+')';
module.exports={rescueSource,tiktokRescue};
