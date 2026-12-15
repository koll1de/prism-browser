'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createHash} = require('node:crypto');
const {createInterface} = require('node:readline');
const {soundCloudLicense} = require('./privacy.cjs');

const widget = 'https://w.soundcloud.com/player/';
const provider = 'https://soundcloud.com';
const files = ['PrismSoundCloud.exe','Microsoft.Web.WebView2.Core.dll','WebView2Loader.dll'];
const resourceKinds = new Map([
  ['Document','subdocument'], ['Script','script'], ['Image','image'], ['Stylesheet','stylesheet'],
  ['Font','font'], ['Media','media'], ['Fetch','xhr'], ['XmlHttpRequest','xhr'],
]);

// Take only a public two-part permalink. Never pass an account URL,
// private share token, query, fragment or redirect to the other session.
function publicTrack(value) {
  if (typeof value !== 'string' || value.length>4096 || /[\\\0-\x20]/.test(value) ||
      !/^https:\/\/(?:www\.)?soundcloud\.com\/[\w-]+\/[\w-]+\/?(?:[?#]|$)/i.test(value)) return null;
  const u = URL.parse(value);
  if (!u || ![provider,'https://www.soundcloud.com'].includes(u.origin) || u.protocol!=='https:' ||
      u.username || u.password || !/^\/[\w-]{1,120}\/[\w-]{1,240}\/?$/.test(u.pathname) ||
      /^\/(?:n|you|search|discover|settings|signin|signout|login|connect|oauth|auth|register|upload|stream|stations|charts|messages|notifications|pages|terms|download|account|subscriptions|premium|go|albums|sets|tracks|playlists|artists|tags|embed|redirect|verify|people)\//i.test(u.pathname) ||
      /\/(?:likes|reposts|sets|tracks|albums|playlists|followers|following|popular-tracks|comments|spotlight)\/?$/i.test(u.pathname) ||
      [...u.searchParams.keys()].some(k=>/token|secret|private|pass|auth|code/i.test(k))) return null;
  return u.pathname.replace(/\/$/,'');
}

function verifiedHelper(directory) {
  const folder=path.join(directory,'soundcloud');
  const hashes=JSON.parse(fs.readFileSync(path.join(__dirname,'soundcloud-player.json'),'utf8'));
  if (!fs.lstatSync(folder).isDirectory() ||
      fs.readdirSync(folder).some(n=>n!=='LICENSE.txt' && !files.includes(n))) throw Error('Unexpected player file');
  for (const name of files) {
    const file=path.join(folder,name), stat=fs.lstatSync(file);
    if (!stat.isFile() || !stat.size || stat.size>8*1024*1024 ||
        createHash('sha256').update(fs.readFileSync(file)).digest('hex')!==hashes[name])
      throw Error('Player verification failed');
  }
  return path.join(folder,files[0]);
}

// Only the fixed widget, its assets and audio requests enter Shield.
// Deny form posts, tracking, redirects to other websites and downloads.
function widgetRequest(track, context, method, address) {
  const url=URL.parse(address), kind=resourceKinds.get(context);
  if (!kind || !url || url.protocol!=='https:' || url.username || url.password || url.port) return null;
  const request={url,kind,method};
  if (soundCloudLicense(request)) return request;
  if (!['GET','HEAD','OPTIONS'].includes(method)) return null;
  if (url.origin==='https://w.soundcloud.com') {
    if (kind==='subdocument' && url.pathname==='/player/' && url.searchParams.get('url')===provider+track) return request;
    if (kind==='script' && url.href===widget+'api.js') return request;
  }
  if (url.hostname.endsWith('.sndcdn.com') && (
      kind==='script' && url.hostname==='widget.sndcdn.com' ||
      ['image','font','stylesheet','media'].includes(kind) ||
      kind==='xhr' && url.hostname==='wave.sndcdn.com')) return request;
  if (url.hostname==='api-widget.soundcloud.com' && kind==='xhr' ||
      url.hostname==='playback.media-streaming.soundcloud.cloud' && ['xhr','media'].includes(kind)) return request;
  return null;
}

function status(value) {
  if (typeof value?.playing!=='boolean' || !Number.isFinite(value.volume) || value.volume<0 || value.volume>1 ||
      !Number.isFinite(value.duration) || value.duration<0 || value.duration>86400 ||
      !Number.isFinite(value.position) || value.position<0 ||
      typeof value.title!=='string' || typeof value.artist!=='string') return null;
  const level=value.volume===0 && value.lastVolume>0 && value.lastVolume<=1 && Number.isFinite(value.lastVolume)
    ? value.lastVolume : value.volume;
  return {version:1, element:true, playing:value.playing, controllable:true, adjustable:true,previous:true,next:true,
    position:Math.min(value.position,value.duration), duration:value.duration, volume:level,
    muted:value.volume===0, title:value.title.slice(0,180), artist:value.artist.slice(0,100)};
}

function createSoundCloudOutput({win, directory, request, scale, notify}) {
  const sources=new Map();
  function open(tab, permalink, volume, change) {
    const track=publicTrack(permalink);
    if (!track || win.isDestroyed()) return null;
    const owner=Symbol(), generation=tab.generation;
    let child, info=null, lastBounds, stopped=false, started=false, transport, seek;
    try {
      const file=verifiedHelper(directory);
      const handle=win.getNativeWindowHandle().readBigUInt64LE();
      child=spawn(file,[String(handle),String(process.pid)],{
        windowsHide:true,cwd:path.dirname(file),stdio:['pipe','pipe','ignore'],
      });
    } catch { notify('SoundCloud player unavailable. Check your Prism installation.'); return null; }

    sources.set(owner,{tab:tab.tab,url:widget,generation});
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
    const timeout=setTimeout(()=>close(true),25000);
    timeout.unref();
    function close(error=false,ended=false) {
      if (stopped) return;
      stopped=true;
      sources.delete(owner);
      clearTimeout(timeout);
      lines.close();
      if (child.stdin.writable) child.stdin.end('stop\n');
      if (child.exitCode===null && child.pid) {
        const timer=setTimeout(()=>{if(child.exitCode===null)child.kill();},2000);
        timer.unref();
        child.once('exit',()=>clearTimeout(timer));
      }
      if (error) notify('SoundCloud could not play this track in its public player.');
      change(ended?'ended':'closed');
    }
    function write(line) {
      if (stopped || !child.stdin.writable) return false;
      if (child.stdin.writableLength>65536) {close(true);return false;}
      child.stdin.write(line+'\n');
      return true;
    }
    child.on('error',()=>close(true));
    child.on('exit',code=>close(code!==0));
    child.stdin.on('error',()=>close(true));
    child.stdout.on('error',()=>close(true));
    lines.on('error',()=>close(true));
    lines.on('line',line=>{
      if (stopped || line.length>24000) return;
      if (line.startsWith('request ')) {
        const [,id,kind,method,raw]=line.split(' ');
        if (!/^[1-9]\d{0,8}$/.test(id) || !raw) return;
        const verdict=ok=>write('allow '+id+' '+(ok?1:0));
        const req=widgetRequest(track,kind,method,Buffer.from(raw,'base64').toString('utf8'));
        if (!req) return verdict(false);
        request(owner,req,reply=>verdict(reply?.cancel===false));
      } else if (line.startsWith('state ') && line.length<4200) {
        let value;
        try {value=JSON.parse(line.slice(6));} catch {return;}
        if (value?.closed===true || value?.error===true)
          return close(value.error===true,started && value.finished===true && !value.error);
        const next=status(value);
        if (!next || !value.ready) return;
        // A sample taken before a Home click can arrive after it. Keep the
        // requested transport state until the widget catches up, bounded
        // so a refused command cannot leave a phantom session behind.
        if (transport && next.playing!==transport.playing && performance.now()<transport.until)
          next.playing=transport.playing;
        else transport=null;
        if (seek && Math.abs(next.position-seek.position)>1.5 && performance.now()<seek.until)
          next.position=seek.position;
        else seek=null;
        const previous=info;
        info=next;
        // A widget can briefly report "playing" before a license is granted.
        if (info.playing && value.position>0 && (!started || !previous?.playing)) {
          started=true;
          clearTimeout(timeout);
          change('playing');
        }
      }
    });
    write('open '+track+' '+(Number.isFinite(volume)?Math.max(0,Math.min(1,volume)):.6));
    return {
      track, close,
      get info(){return info;},
      control(action,value=0) {
        if (!info || !['play','pause','volume','mute','seek'].includes(action) ||
            !Number.isFinite(value) || value<0 || value>1 || !write(action+' '+value)) return false;
        if (action==='play' || action==='pause') {
          transport={playing:action==='play',until:performance.now()+1400};
          info={...info,playing:transport.playing};
        } else if (action==='seek' && info.duration>0) {
          seek={position:value*info.duration,until:performance.now()+1400};
          info={...info,position:seek.position};
        }
        return true;
      },
      place(rect) {
        let line=started?'hide':'prepare';
        if (rect && this.showWidget && rect.width>=235 && rect.height>=142) {
          const width=Math.min(380,rect.width-16),height=Math.min(181,rect.height-16);
          const bottom=rect.height>285 ? 64 : 8;
          const values=[rect.x+rect.width-width-10,rect.y+rect.height-height-bottom,width,height];
          const factor=scale();
          line='show '+values.map(v=>Math.max(0,Math.round(v*factor))).join(' ');
        }
        if (line!==lastBounds) {lastBounds=line;write(line);}
      },
    };
  }
  return {open,source:id=>sources.get(id)};
}

module.exports={publicTrack, widgetRequest, status, createSoundCloudOutput};
