'use strict';

// Run only after Chromium reports playback. This function lives in the same
// isolated world as the other tab probes. It never requests an image, reads
// media URLs into the shell or installs a bridge in a website.
function inspectMedia(action, value, expected) {
  const state = globalThis.__prismMedia ??= {version:0};
  const host = location.hostname.replace(/^www\./,'');
  const youtube = host === 'youtube.com' || host === 'm.youtube.com';
  const music = host === 'music.youtube.com';
  const spotify = host === 'open.spotify.com';
  const cloud = host === 'soundcloud.com';
  const tiktok = host === 'tiktok.com' || host === 'm.tiktok.com';
  const find = selector => document.querySelector(selector);
  const label = el => (el?.textContent || '').trim().slice(0,160);
  const available = button => button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
    button.getClientRects().length > 0;
  // Some music sites keep their audio element outside the document. Use
  // their existing transport controls when they are actually present.
  const controls = youtube ? ['.ytp-play-button','.ytp-prev-button','.ytp-next-button'] :
    music ? ['ytmusic-player-bar #play-pause-button','ytmusic-player-bar .previous-button','ytmusic-player-bar .next-button'] :
    spotify ? ['[data-testid="control-button-playpause"]','[data-testid="control-button-skip-back"]','[data-testid="control-button-skip-forward"]'] :
    cloud ? ['.playControl','.skipControl__previous','.skipControl__next'] : [];
  const [mainToggle,previous,next] = controls.map(find);
  const preview = spotify ? find('button[data-testid="play-pause-button"]') : null;
  const toggle = mainToggle || preview;
  const buttonPlaying = /^(pause|pausieren)$/i.test(toggle?.getAttribute('aria-label')||'') ||
    (cloud && toggle?.classList.contains('playing'));
  const slider = name => {
    if (!spotify) return null;
    const node=find('[data-testid="'+name+'"] input[type=range]');
    return node && !node.disabled && Number(node.max)>Number(node.min) ? node : null;
  };
  const progress=slider('playback-progressbar'), level=slider('volume-bar');
  const fraction = input => (input.valueAsNumber-Number(input.min))/(Number(input.max)-Number(input.min));
  const adjust = (input,amount) => {
    input.valueAsNumber=Number(input.min)+amount*(Number(input.max)-Number(input.min));
    for (const type of ['input','change']) input.dispatchEvent(new Event(type,{bubbles:true}));
  };
  const media = Array.from(document.querySelectorAll('audio,video')).slice(0,96);
  const playing = m => !m.ended && !m.paused && m.readyState >= 1;
  const sounding = m => playing(m) && !m.muted && m.volume > 0;
  const last = state.element?.deref();
  const current = (last?.isConnected && sounding(last) && last) || media.find(sounding) ||
    (last?.isConnected && !last.ended && !last.error ? last : null) ||
    media.find(m => playing(m) && (m.controls || !m.muted || youtube || music));
  // SoundCloud also uses a detached audio element. The native controls
  // remain available through the same isolated-world bar as the widget.
  const bar=cloud && !current ? globalThis.__prismCloudBar : null;
  const native=bar?.nativeStatus();
  const session = navigator.mediaSession;
  const meta = session?.metadata;
  const picture = tiktok && globalThis.__prismPicture?.current;
  const synced = current && picture?.video===current ? picture : null;
  const length = synced?.seconds ?? current?.duration;
  // Players often reuse one element for the next track. Keep that
  // distinction local so a stale Resume can't start a replacement.
  const source = current?.currentSrc || native?.path || '';
  if (current !== last || ((current || native) && state.source!==source)) {
    state.element = current ? new WeakRef(current) : null;
    state.source = source;
    state.version++;
    state.artKey = null;
  }
  if (action) {
    if (expected !== state.version) return null;
    if (action === 'previous' || action === 'next') {
      const button = action === 'previous' ? previous : next;
      if (available(button)) button.click();
    } else if (action === 'play' || action === 'pause') {
      if (current) {
        if (action === 'pause') current.pause();
        else current.play().catch(()=>{});
      } else if (available(toggle)) {
        // A detached player's toggle may have changed since the last poll.
        if (action==='play' && (buttonPlaying || session?.playbackState==='playing')) return true;
        toggle.click();
      } else return null;
    } else if (current) {
      if (action === 'seek' && Number.isFinite(length)) current.currentTime = length * value;
      if (action === 'volume') {
        current.volume = value;
        current.muted = value === 0;
      }
      if (action === 'mute') current.muted = !current.muted;
    } else if (native) return bar.nativeControl(action,value);
    else if (action === 'seek' && progress) adjust(progress,value);
    else if (action === 'volume' && level) adjust(level,value);
    else if (action === 'mute' && level) {
      if (fraction(level)>0) { state.volume=fraction(level); adjust(level,0); }
      else adjust(level,state.volume||.7);
    }
    return true;
  }
  const title = meta?.title || (preview && label(find('[data-testid="entity-title"]'))) ||
    (spotify ? label(find('[data-testid="context-item-info-title"]')) :
    cloud ? label(find('.playbackSoundBadge__titleLink [aria-hidden=true]')) || label(find('.playbackSoundBadge__titleLink')) : music ? label(find('ytmusic-player-bar .title')) : '') ||
    document.title.replace(/^(▶\s*|\(\d+\+?\)\s*)|\s*[-–]\s*(YouTube( Music)?|Spotify|SoundCloud)$/gi,'');
  const artist = meta?.artist || (preview && label(find('[data-testid="subtitle"]'))) ||
    (spotify ? label(find('[data-testid="context-item-info-artist"]')) :
    cloud ? label(find('.playbackSoundBadge__lightLink')) : youtube ? label(find('#owner #channel-name')) :
    music ? label(find('ytmusic-player-bar .byline')) : '');
  const duration = progress ? label(find('[data-testid="playback-duration"]')).split(':')
    .reduce((n,part)=>n*60+Number(part),0) : 0;
  const result = {
    version:state.version, element:!!current, ended:!!last?.ended && !current,
    playing:current ? playing(current) : !!buttonPlaying || session?.playbackState === 'playing',
    controllable:!!current || !!available(toggle), previous:!!available(previous), next:!!available(next),
    position:current?.currentTime ?? native?.position ?? (progress ? duration*fraction(progress) : 0),
    duration:length ?? native?.duration ?? duration,
    muted:!!(current?.muted || native?.muted), adjustable:!!(current||level||native?.adjustable),
    volume:current?.volume ?? native?.volume ?? (level ? fraction(level) : 1), rate:current?.playbackRate || 1,
    title:(synced?.caption || (tiktok ? title.replace(/^\s*\(\d+\+?\)\s*/,'').replace(/^TikTok\s*[-–]\s*Make Your Day$/i,'TikTok') : title)).slice(0,180),
    artist:(synced?.creator || artist).slice(0,100)
  };
  // A paused session can expire while its document and media survive.
  // Ask for fresh artwork when the same media starts again.
  if (current && !result.playing) {
    state.artKey=null;
    return result;
  }
  // Only draw pixels the document can already read. Cross-origin, protected
  // or missing artwork falls back to a local tile in the player.
  const key = result.title + '\n' + result.artist;
  if (state.artKey !== key || state.retryAt && performance.now() > state.retryAt) {
    const first = state.artKey !== key;
    state.artKey = key;
    state.retryAt = first ? performance.now()+1800 : 0;
    result.art = '';
    try {
      const sources = meta?.artwork?.slice(0,10).map(a => a.src) || [];
      const cover = sources.length && Array.from(document.images).slice(0,320)
        .find(img => img.naturalWidth && sources.includes(img.currentSrc));
      const img = cover || (preview && document.images[0]) || (spotify && find('[data-testid="now-playing-widget"] img')) ||
        (music && find('ytmusic-player-bar img')) || current;
      const w = img?.naturalWidth || img?.videoWidth, h = img?.naturalHeight || img?.videoHeight;
      if (w && h) {
        const canvas = document.createElement('canvas'), size = Math.min(w,h);
        canvas.width = canvas.height = 144;
        canvas.getContext('2d',{alpha:false}).drawImage(img,(w-size)/2,(h-size)/2,size,size,0,0,144,144);
        result.art = canvas.toDataURL('image/webp',.84);
        state.retryAt = 0;
      }
    } catch { /* The local tile needs no network access. */ }
  }
  return result;
}

const probe = '(' + inspectMedia.toString() + ')';
const buttons = new Set(['play','pause','mute','previous','next']);
function mediaCommand(action, value, version) {
  if (!Number.isSafeInteger(version) || version < 0) return null;
  if (buttons.has(action)) value = 0;
  else if (!['seek','volume'].includes(action) || !Number.isFinite(value) || value < 0 || value > 1) return null;
  return probe + '(' + JSON.stringify(action) + ',' + value + ',' + version + ')';
}
module.exports = {mediaProbe:probe+'()', mediaCommand};
