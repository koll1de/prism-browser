'use strict';
const {mediaProbe,mediaCommand} = require('./player-probe.cjs');
const RESUME_MS = 9000;

// Each tab owns at most one transport. An old document, closed tab or
// delayed response cannot reattach to another tab's session.
function nowPlaying({evaluate, online, emit, render}) {
  const sessions = new Map(), tiles = new WeakMap(), checking = new Set();
  let serial = 0, nextTile = 0, selected = null, collapsed = false;
  let home = false, visit = 0;
  const current = s => sessions.get(s.tab) === s && s.generation === s.tab.generation &&
    !s.tab.wc.isDestroyed() && online();
  const text = (value,limit) => typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g,' ').slice(0,limit).trim() : '';
  function display() {
    // On return, wait for the first check of each candidate. Otherwise a
    // paused title or a single card can flash before the source list.
    if (!home || checking.size) return;
    // Assign fallback artwork in tab playback order, independent of how
    // quickly each website answered. Keep it when that tab resumes.
    const items = [];
    for (const s of sessions.values()) {
      if (!s.item) continue;
      if (!tiles.has(s.tab)) tiles.set(s.tab,nextTile++);
      items.push({...s.item,tile:tiles.get(s.tab)});
    }
    if (!items.some(it => it.id === selected)) selected = null;
    if (!items.length) collapsed = false;
    if (items.length === 1 && !collapsed) selected = items[0].id;
    render({items,selected});
  }
  function setHome(enabled) {
    if (home === enabled) return;
    home = enabled;
    visit++;
    checking.clear();
    for (const s of sessions.values()) {
      clearTimeout(s.timer);
      if (!home) s.resumeUntil = 0;
      if (home) {
        checking.add(s);
        schedule(s,0);
      }
    }
    if (!home) render({items:[],selected:null});
  }
  function forget(tab) {
    const s = sessions.get(tab);
    if (!s) return;
    sessions.delete(tab);
    clearTimeout(s.timer);
    if (s.tabMuted && !tab.wc.isDestroyed()) tab.wc.setAudioMuted(false);
    if (checking.delete(s) || s.item) display();
  }
  function schedule(s,ms) {
    clearTimeout(s.timer);
    if (!home) return;
    s.timer = setTimeout(()=>refresh(s),ms);
    s.timer.unref();
  }
  async function refresh(s) {
    if (!home || !current(s) || s.commanding) return;
    if (s.pending) { s.again = true; return; }
    const {wc} = s.tab, started = visit, command = s.command;
    s.pending = true;
    const output = s.tab.protectedAudio;
    const info = output ? output.info : await evaluate(wc,mediaProbe);
    s.pending = false;
    if (!current(s)) return;
    if (started !== visit || command !== s.command || output!==s.tab.protectedAudio) return schedule(s,0);
    const audible = !s.stopped && (wc.isCurrentlyAudible() || s.tabMuted);
    const playing = !info?.ended && (info?.element ? info.playing : audible || info?.playing && info.controllable);
    const old = s.item;
    // Only an explicit Home pause gets a brief way back, and only for
    // this media source during this visit. A site pause still disappears.
    const remaining = (s.resumeUntil || 0) - Date.now();
    const paused = !playing && !!old && remaining>0 && !info?.ended &&
      !!info?.controllable && info.version===s.version;
    if (!playing && !paused) {
      // The media event can precede the element becoming ready.
      if (!old && !s.stopped && !info?.ended && ++s.attempts < 4) {
        if (checking.delete(s)) display();
        return schedule(s,250);
      }
      return forget(s.tab);
    }
    if (playing) s.resumeUntil=0;
    if (!old && [...sessions.values()].some(other=>other.item)) {
      selected = null;
      collapsed = false;
    }
    let host;
    try { host = new URL(s.tab.url).hostname.replace(/^www\./,''); } catch { return forget(s.tab); }
    const duration = Number.isFinite(info?.duration) && info.duration>0 ? info.duration : 0;
    const art = info?.art === undefined ? old?.art : typeof info.art==='string' && info.art.length<65536 &&
      /^data:image\/webp;base64,[A-Za-z0-9+/]+=*$/.test(info.art) ? info.art : '';
    s.version = info?.version;
    s.item = {
      id:s.id, host, title:text(info?.title || wc.getTitle(),180) || host,
      artist:text(info?.artist,100), art, duration, paused,
      position:duration ? Math.min(duration,Math.max(0,Number(info?.position)||0)) : 0,
      rate:Number.isFinite(info?.rate) ? info.rate : 1,
      volume:info?.adjustable ? Math.min(1,Math.max(0,Number(info.volume)||0)) : 1,
      muted:!!(info?.muted || s.tabMuted), adjustable:!!info?.adjustable,
      controllable:!!info?.controllable, previous:!!info?.previous, next:!!info?.next
    };
    checking.delete(s);
    display();
    const delay = s.again ? 80 : 950;
    schedule(s,paused ? Math.min(remaining,delay) : delay);
    s.again = false;
  }
  function watch(tab) {
    const wake = () => {
      if (!online() || tab.wc.isDestroyed() || !tab.url) return;
      let s = sessions.get(tab);
      if (!s) {
        s = {tab,id:++serial,generation:tab.generation,attempts:0};
        sessions.set(tab,s);
      }
      s.stopped = false;
      schedule(s,90);
    };
    const changed = () => {
      const s = sessions.get(tab);
      if (s) schedule(s,80);
    };
    tab.wc.on('media-started-playing',wake);
    tab.wc.on('audio-state-changed',(event,info)=>(info ?? event)?.audible ? wake() : changed());
    tab.wc.on('media-paused',()=>{
      const s=sessions.get(tab);
      if (s) s.stopped=true;
      changed();
    });
    return wake;
  }
  async function control(message) {
    if (!home || checking.size || !message || typeof message !== 'object') return;
    const {id,action,value} = message;
    const s = [...sessions.values()].find(s=>s.id===id);
    if (!s?.item || !current(s)) return;
    if (action === 'expand') {
      selected = id;
      collapsed = false;
      return display();
    }
    if (id !== selected) return;
    if (action === 'collapse') {
      selected = null;
      collapsed = true;
      return display();
    }
    const {tab} = s;
    const output = tab.protectedAudio;
    const perform = code => output ? output.control(action,value) : evaluate(tab.wc,code);
    if (action === 'open') return emit({evt:'selectSource',tab:tab.tab});
    if (action === 'mute' && !s.item.adjustable) {
      s.tabMuted = !s.tabMuted;
      tab.wc.setAudioMuted(s.tabMuted);
      if (!s.tabMuted && !s.item.paused) tab.playback.resume();
      s.item.muted = s.tabMuted;
      return display();
    }
    const code = mediaCommand(action,value,s.version);
    if (!code) return;
    if (action==='play' || action==='pause') {
      const resume = action==='play';
      if (s.commanding || !s.item.controllable || s.item.paused!==resume ||
          (resume && !(s.resumeUntil>Date.now()))) return;
      // Discard any probe started before this command. A stale playing
      // response must not erase the pause the user just requested.
      const started = visit;
      s.command = (s.command || 0)+1;
      s.commanding = true;
      try {
        if (resume && !output) tab.playback.resume();
        const ok = await perform(code);
        if (ok && !resume && home && started===visit && current(s)) s.resumeUntil=Date.now()+RESUME_MS;
      } finally {
        s.commanding=false;
        if (current(s)) schedule(s,0);
      }
      return;
    }
    if (['mute','volume'].includes(action) && !s.item.adjustable) return;
    if (action === 'seek' && !s.item.duration) return;
    if (['next','previous'].includes(action) && !s.item[action]) return;
    if (!output && !s.item.paused && (action==='mute' && s.item.muted || action==='volume' && value>0)) {
      // After a long mute, the background policy can also silence the
      // tab itself. Restore that layer when the user turns sound back on.
      tab.playback.resume();
    }
    await perform(code);
    if (current(s)) schedule(s,55);
  }
  return {watch,forget,control,setHome};
}

module.exports = {nowPlaying};
