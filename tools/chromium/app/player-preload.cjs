'use strict';
// No bridge is exposed. Only this local, script-free document can display
// playback data or issue a transport command.
const {ipcRenderer} = require('electron');
if (process.isMainFrame && location.href==='prism-ui://player/') {
  window.addEventListener('DOMContentLoaded',()=>{
    const $ = id=>document.getElementById(id);
    const player=$('player'), sources=$('sources'), seek=$('seek'), volume=$('volume');
    let active=null, stamp=0, frame=0, seekUntil=0, seekTarget=0, volumeUntil=0, shape='';
    const send=(action,value,id=active?.id)=>ipcRenderer.send('prism:transport',{action,value,id});
    const tile=()=>$('tile').content.firstElementChild.cloneNode(true);
    $('track').prepend(tile());
    const marks=['record','orbit','peaks','sun'];
    function brand(host) {
      if (['m.youtube.com','youtube.com','music.youtube.com'].includes(host)) return 'youtube';
      if (host==='open.spotify.com') return 'spotify';
      if (host==='soundcloud.com') return 'cloud';
      return 'note';
    }
    function artwork(target,item) {
      const source=brand(item.host);
      const cover=target.querySelector('.cover'), image=cover.querySelector('img');
      const art=cover.querySelector('.art');
      art.classList.toggle('service',source!=='note');
      art.querySelector('use').setAttribute('href','#'+(source==='note' ? marks[item.tile%marks.length] : source));
      if ((image.getAttribute('src')||'')===(item.art||'')) return;
      image.hidden=true;
      art.removeAttribute('hidden');
      if (!item.art) {
        image.onload=null;
        image.removeAttribute('src');
        return;
      }
      image.onload=()=>{
        image.hidden=false;
        art.setAttribute('hidden','');
      };
      image.src=item.art;
    }
    function button(node,icon,label) {
      node.setAttribute('aria-label',label);
      node.title=label;
      node.querySelector('use').setAttribute('href','#'+icon);
    }
    const fmt=n=>{
      n=Math.max(0,Math.floor(n));
      const part=k=>String(k).padStart(2,'0');
      return (n>=3600?Math.floor(n/3600)+':'+part(Math.floor(n/60)%60):Math.floor(n/60))+':'+part(n%60);
    };
    function position() {
      if (!active?.duration) return 0;
      if (performance.now()<seekUntil) return seekTarget;
      const delta=active.paused ? 0 : (performance.now()-stamp)*active.rate/1000;
      return Math.max(0,Math.min(active.duration,active.position+delta));
    }
    function tick() {
      if (!active) return;
      const pos=position(), max=active.duration;
      const fraction=max?pos/max:0;
      if (performance.now()>=seekUntil) seek.value=Math.round(fraction*1000);
      $('scrub').style.setProperty('--played',(fraction*100)+'%');
      const time=max?fmt(pos):active.paused?'Paused':'Playing';
      if ($('position').textContent!==time) $('position').textContent=time;
      if (max) seek.setAttribute('aria-valuetext',time+' of '+fmt(max));
    }
    function level(n) {
      volume.value=n;
      volume.setAttribute('aria-valuetext',n+'%');
      $('level').style.setProperty('--volume',n+'%');
    }
    function seekTo(seconds) {
      if (!active?.duration) return;
      // The thumb is a visual approximation. Never round a skip to one
      // of its 1,000 stops, even on a multi-hour recording.
      seekTarget=Math.max(0,Math.min(active.duration,seconds));
      seekUntil=performance.now()+500;
      const fraction=seekTarget/active.duration;
      seek.value=Math.round(fraction*1000);
      send('seek',fraction);
      tick();
    }
    function step(direction) {
      if (!active) return;
      if (active[direction]) send(direction);
      else if (active.duration) seekTo(position()+(direction==='previous'?-10:10));
    }
    function show(item,count) {
      if (active?.id!==item.id || active?.title!==item.title) seekUntil=volumeUntil=0;
      active=item;
      stamp=performance.now();
      artwork(player,item);
      $('title').textContent=item.title;
      $('artist').textContent=(item.paused?'Paused  /  ':'')+(item.artist||item.host);
      $('track').title=[item.title,item.artist,'Go to '+item.host].filter(Boolean).join('\n');
      $('track').setAttribute('aria-label',$('track').title);
      $('more').hidden=count<=1;
      $('count').textContent='+'+(count-1);
      $('more').title='Show all '+count+' media tabs';
      $('more').setAttribute('aria-label',$('more').title);
      $('previous').hidden=!item.previous&&!item.duration;
      $('next').hidden=!item.next&&!item.duration;
      button($('previous'),item.previous?'prev-icon':'back10',item.previous?'Previous track':'Back 10 seconds');
      button($('next'),item.next?'next-icon':'ahead10',item.next?'Next track':'Forward 10 seconds');
      if (item.paused) button($('play'),'play-icon','Resume');
      else button($('play'),item.controllable?'pause-icon':'jump',item.controllable?'Pause':'Go to player');
      const quiet=item.muted || item.volume===0;
      button($('mute'),quiet?'muted':'speaker',quiet?'Unmute':'Mute');
      $('level').hidden=!item.adjustable;
      if (performance.now()>=volumeUntil) level(quiet?0:Math.round(item.volume*100));
      $('length').textContent=item.duration?fmt(item.duration):'';
      seek.hidden=seek.disabled=!item.duration;
      tick();
      if (item.duration && !item.paused && !frame) frame=setInterval(tick,50);
      if ((!item.duration || item.paused) && frame) { clearInterval(frame);frame=0; }
    }
    function icons(items) {
      active=null;
      clearInterval(frame);
      frame=0;
      for (const old of [...sources.children]) {
        if (!items.some(it=>it.id===Number(old.dataset.id))) old.remove();
      }
      // Brand marks alone leave two tabs from the same service identical.
      // Only label collisions, in the same order as the source strip.
      const groups=new Map();
      for (const item of items) {
        const source=brand(item.host);
        const key=source==='note'?item.host:source;
        if (!groups.has(key)) groups.set(key,[]);
        groups.get(key).push(item);
      }
      const labels=new Map();
      for (const group of groups.values()) {
        if (group.length>1) group.forEach((item,i)=>labels.set(item,i+1));
      }
      for (const item of items) {
        let b=sources.querySelector('[data-id="'+item.id+'"]');
        if (!b) {
          b=document.createElement('button');
          b.append(tile());
          b.dataset.id=item.id;
          b.onclick=()=>send('expand',undefined,item.id);
          sources.append(b);
        }
        const label=labels.get(item);
        const cover=b.querySelector('.cover');
        if (label) cover.dataset.number=String(label);
        else delete cover.dataset.number;
        cover.classList.toggle('paused',!!item.paused);
        b.title=(label?label+'. ':'')+(item.paused?'Paused  /  ':'')+item.title+' ('+item.host+')';
        b.setAttribute('aria-label','Show '+b.title);
        artwork(b,item);
      }
    }
    ipcRenderer.on('prism:playing',(_,data)=>{
      if (!data?.items?.length) return;
      document.body.classList.toggle('still',!data.motion);
      const glass=Number.isInteger(data.opacity);
      document.body.classList.toggle('glass',glass);
      document.body.classList.toggle('light',glass && data.light);
      document.body.style.setProperty('--alpha',glass ? data.opacity/100 : 1);
      const chosen=data.items.find(it=>it.id===data.selected);
      const mode=chosen?'card':'icons';
      const focus=document.activeElement!==document.body;
      const last=active?.id;
      player.hidden=!chosen;
      sources.hidden=!!chosen;
      if (chosen) show(chosen,data.items.length);
      else icons(data.items);
      if (mode!==shape) {
        shape=mode;
        player.classList.toggle('show',!!chosen);
        sources.classList.toggle('show',!chosen);
        if (focus) {
          const target=chosen ? $('play') : sources.querySelector('[data-id="'+last+'"]')||sources.firstElementChild;
          target?.focus({preventScroll:true});
        }
      }
    });
    $('track').onclick=()=>send('open');
    $('collapse').onclick=$('more').onclick=()=>send('collapse');
    $('play').onclick=()=>{ if (active) send(active.paused?'play':active.controllable?'pause':'open'); };
    $('mute').onclick=()=>{ if (active) active.volume===0 ? send('volume',.7) : send('mute'); };
    $('previous').onclick=()=>step('previous');
    $('next').onclick=()=>step('next');
    seek.oninput=()=>{ if (active) {seekTarget=active.duration*seek.valueAsNumber/1000;seekUntil=Infinity;tick();} };
    seek.onchange=()=>{ if (active) seekTo(active.duration*seek.valueAsNumber/1000); };
    seek.onpointercancel=()=>{seekUntil=0;};
    volume.oninput=()=>{
      volumeUntil=performance.now()+450;
      level(volume.valueAsNumber);
      send('volume',volume.valueAsNumber/100);
    };
    sources.onwheel=e=>{ if (e.deltaY) sources.scrollLeft+=e.deltaY; };
    document.addEventListener('keydown',e=>{ if (e.key==='Escape' && active) send('collapse'); });
  });
}
