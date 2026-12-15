'use strict';
const {soundCloudLicense} = require('./privacy.cjs');

// Keep a small, per-document set of streaming origins. Do not retain video
// URLs, query strings, media bytes or identifiers after the request finishes.
function streamKind({url,kind,method} = {}) {
  if (!url || !['https:','http:'].includes(url.protocol)) return null;
  if (soundCloudLicense({url,kind,method})) return 'license';
  if (kind==='xhr' && ['GET','HEAD','OPTIONS'].includes(method) &&
      !url.username && !url.password) {
    if (['https://api-v2.soundcloud.com','https://api-widget.soundcloud.com'].includes(url.origin) &&
        (/^\/media\/[\w%:.-]+\/[\w%.-]+\/stream\/[\w-]{1,48}\/?$/.test(url.pathname) ||
         /^\/tracks\/\d+(?:\/stream)?\/?$/.test(url.pathname))) return 'cloud-audio';
    if (url.origin==='https://playback.media-streaming.soundcloud.cloud' &&
        /\.(?:m3u8|mp4|m4s|aac|m4a|ts)$/i.test(url.pathname)) return 'segment';
  }
  const googleVideo = /(^|\.)googlevideo\.com$/i.test(url.hostname) &&
    /^\/videoplayback(?:\/|$)/.test(url.pathname);
  if (method !== 'GET' && method !== 'HEAD' && !(googleVideo && method === 'POST')) return null;
  if (kind === 'media') return 'element';
  if (kind !== 'xhr') return null;
  if (googleVideo) return 'playback';
  if (/\.(?:m3u8|mpd|m4a|m4s|aac|mp3|ogg|opus|webm|mp4|ts|flac|wav)$/i.test(url.pathname)) return 'segment';
  return null;
}

// A playing SoundCloud queue needs its next track, stream and cover even
// when the page is hidden. These still pass through Shield and its lists.
function queueRead({url,kind,method}={}) {
  if (!url || url.protocol!=='https:' || url.username || url.password || url.port ||
      !['GET','HEAD','OPTIONS'].includes(method)) return false;
  if (kind==='image') return /^i[1-4]\.sndcdn\.com$/.test(url.hostname) &&
    /^\/(?:artworks|avatars)-[\w-]+\.(?:png|jpe?g|webp)$/i.test(url.pathname);
  if (url.hostname==='api-v2.soundcloud.com' && kind==='xhr') {
    return streamKind({url,kind,method})==='cloud-audio' ||
      /^\/tracks\/\d+\/related\/?$/.test(url.pathname) ||
      (url.pathname==='/tracks' && /^\d{1,20}(?:,\d{1,20}){0,99}$/.test(url.searchParams.get('ids')||''));
  }
  return url.hostname==='playback.media-streaming.soundcloud.cloud' &&
    (kind==='media'||kind==='xhr') && /\.(?:m3u8|mp4|m4s|aac|m4a|ts)$/i.test(url.pathname);
}

function playback(wc) {
  const origins = new Set();
  let visible = false, continuing = false, mutedByUs = false, quiet, cloud=false, running=false, requested=false;
  const soundCloud=()=>/^https:\/\/(?:www\.)?soundcloud\.com\//.test(wc.getURL?.()||'');
  const audible = () => !wc.isDestroyed() && !wc.isAudioMuted?.() && wc.isCurrentlyAudible?.() === true;
  // Chromium can report silence for an entire song at low volume. A real
  // media-start event may keep an existing SoundCloud queue alive, but it
  // cannot start background access for an unrelated page or a hidden tab.
  const quietTrack = () => cloud && running && !wc.isDestroyed() && !wc.isAudioMuted?.() && soundCloud();
  function checkSilence(ms) {
    clearTimeout(quiet);
    quiet=setTimeout(()=>{if (continuing && !audible() && !quietTrack()) silence();},ms);
    quiet.unref();
  }
  function stop() {
    clearTimeout(quiet);
    if (continuing && !wc.isDestroyed()) wc.setBackgroundThrottling?.(true);
    continuing = false;
  }
  function silence() {
    stop();
    if (!wc.isDestroyed() && !wc.isAudioMuted?.() && wc.setAudioMuted) {
      wc.setAudioMuted(true);
      mutedByUs = true;
    }
  }
  function select(show) {
    if (visible === show || wc.isDestroyed()) return;
    visible = show;
    if (show) {
      stop();
      if (mutedByUs) wc.setAudioMuted(false);
      mutedByUs = false;
    } else if (audible() || (requested && quietTrack())) {
      // Keep the existing player and source format intact while hiding it.
      continuing = true;
      wc.setBackgroundThrottling?.(false);
    } else silence();
  }
  wc.on('media-started-playing',()=>{running=true});
  // Electron reports the state on the event itself.
  wc.on('audio-state-changed',(event,state) => {
    if (!continuing) return;
    clearTimeout(quiet);
    if (!(state ?? event)?.audible) {
      // Silence in a track or a short rebuffer should not stall its player.
      checkSilence(15000);
    }
  });
  wc.on('media-paused',()=>{
    running=false;
    if (!continuing || audible()) return;
    // Let the next player attach, with a bounded grace period for licensing.
    if (!cloud && !origins.has('segment https://playback.media-streaming.soundcloud.cloud')) return silence();
    checkSilence(cloud?15000:3500);
  });
  wc.once('destroyed',stop);
  return {
    select,
    reset() {stop();origins.clear();cloud=false;running=false;requested=false;},
    soundCloudPlaying() {requested=cloud=soundCloud();},
    // Turning sound back on can restore a silenced background player.
    resume() {
      if (visible || wc.isDestroyed()) return;
      if (mutedByUs) wc.setAudioMuted(false);
      mutedByUs = false;
      continuing = true;
      wc.setBackgroundThrottling?.(false);
      checkSilence(15000);
    },
    get playing() {return continuing;},
    remember(req) {
      const type = streamKind(req);
      if (!visible || !type) return;
      if (!cloud && queueRead(req) && soundCloud()) cloud=true;
      const key = type+' '+req.url.origin;
      origins.delete(key);
      if (origins.size >= 24) origins.delete(origins.values().next().value);
      origins.add(key);
    },
  };
}
module.exports = {playback};
