'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SHELL = 'prism-ui://shell/index.html?native=1';
const isId = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const text = (s, max) => typeof s === 'string' && s.length <= max;
const tabCommands = new Set(['stop', 'back', 'forward', 'soundcloud_checks', 'soundcloud_download',
  'forget', 'site_info', 'reset_permissions']);
const requests = new Set(['probe_idle', 'probe_media', 'play_tiktok', 'stop_tiktok', 'pin_preview', 'unpin_preview']);

function webURL(value, benchmark = null) {
  if (!text(value, 16384) || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (benchmark && url.origin !== new URL(benchmark).origin) return null;
    return url.href;
  } catch { return null; }
}

// Only the shell's main frame can request an action. Reconstruct commands
// explicitly. Internal messages (shield, staged paths, media results) never
// belong on the public-facing interface.
function command(message, benchmark = null) {
  if (!message || typeof message !== 'object') return null;
  const {cmd, tab, id, action} = message;
  if (cmd === 'ready') return {cmd};
  if (cmd === 'refresh_lists' && !benchmark) return {cmd};
  if (cmd === 'refresh_av' && !benchmark) return {cmd};
  if (cmd === 'private_end' && !benchmark) return {cmd};
  if (cmd === 'download_folder' && !benchmark && ['pick', 'reset'].includes(action)) return {cmd, action};
  if (!benchmark && cmd === 'extensions') {
    if (action === 'list') return {cmd, action};
    if (action === 'install' && text(message.input,8192)) return {cmd, action, input:message.input};
    if (['enable','disable','remove','popup'].includes(action) && text(id,32) && /^[a-p]{32}$/.test(id))
      return {cmd, action, id};
  }
  // Legacy wire name for pausing or resuming browser traffic.
  if (cmd === 'vpn' && typeof message.on === 'boolean') return {cmd, on: message.on};
  if (cmd === 'allow' && text(message.host, 253) && /^[a-z0-9.:[\]-]+$/i.test(message.host)
      && typeof message.allow === 'boolean') return {cmd, host: message.host, allow: message.allow};
  if (cmd === 'window' && ['min', 'max', 'close', 'fullscreen'].includes(action)) return {cmd, action};
  if ((cmd === 'open_download' || cmd === 'cancel_video') && isId(id)) return {cmd, id};
  if (cmd === 'sync') {
    const {cur, show, modal, rect, web} = message;
    if (!Array.isArray(web) || web.length > 2048 || !web.every(isId) ||
        (cur !== 0 && (!isId(cur) || !web.includes(cur))) || typeof show !== 'boolean' ||
        typeof modal !== 'boolean' || !rect) return null;
    const {x,y,w,h} = rect;
    if (![x,y,w,h].every(n => Number.isInteger(n) && Math.abs(n) <= 65536)) return null;
    return {cmd, cur, show, modal, web, rect: {x,y,w,h},
      home:message.home===true,horizontal:message.horizontal===true,
      scrollbar:['slim','system'].includes(message.scrollbar) ? message.scrollbar : 'prism',
      playerOpacity:Number.isInteger(message.playerOpacity) && message.playerOpacity>=0 &&
        message.playerOpacity<=100 ? message.playerOpacity : null,
      playerLight:message.playerLight===true,
      panel:message.panel===true,motion:message.motion!==false};
  }
  if (!isId(tab)) return null;
  if (cmd === 'load') {
    const url = webURL(message.url, benchmark);
    return url && {cmd, tab, url, ...(message.private === true && !benchmark ? {private:true} : {})};
  }
  if (tabCommands.has(cmd)) return {cmd, tab};
  if (cmd === 'find' && text(message.text, 256) && message.text)
    return {cmd, tab, text: message.text, forward: message.forward !== false, next: message.next === true};
  if (cmd === 'find_stop') return {cmd, tab, keep: message.keep === true};
  if (!isId(id)) return null;
  if (requests.has(cmd)) return {cmd, tab, id};
  if (cmd === 'select_post' && text(message.url, 4096)) return {cmd, tab, id, url: message.url};
  if (cmd === 'save_video') {
    const {start, end} = message;
    if (start === undefined && end === undefined) {
      return {cmd, tab, id, action: action === 'original' ? 'original' : ''};
    }
    if ((start === 0 || isId(start)) && isId(end) && end > start) return {cmd, tab, id, start, end};
  }
  return null;
}

function testProfile(profile, url) {
  if (profile === undefined && url === undefined) return null;
  if (!url || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/prism-benchmark$/.test(url) ||
      webURL(url) !== url) throw Error('Invalid benchmark loopback URL');
  if (!profile || !path.isAbsolute(profile) || path.normalize(profile) !== profile ||
      !/^PrismBench-[0-9a-f]{32}$/i.test(path.basename(profile))) throw Error('Invalid benchmark directory name');
  if (!fs.lstatSync(profile).isDirectory()) throw Error('Expected an ordinary benchmark directory');
  const tmp = fs.realpathSync.native(os.tmpdir());
  if (fs.realpathSync.native(path.dirname(profile)) !== tmp ||
      path.dirname(fs.realpathSync.native(profile)) !== tmp) throw Error('Benchmark directory outside temporary root');
  if (fs.readdirSync(profile).length !== 0) throw Error('Benchmark directory is not empty');
  return {profile, url};
}

const webPreferences = Object.freeze({
  sandbox: true, contextIsolation: true, nodeIntegration: false,
  nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
  webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
  plugins: false, devTools: false, navigateOnDragDrop: false, spellcheck: false,
  safeDialogs: true, disableDialogs: true,
});
// Chromium's built-in PDF viewer. It runs as an internal page inside the
// tab that opened the PDF. Sites cannot load its files themselves.
function pdfViewer(url) {
  const u = typeof url === 'string' ? URL.parse(url) : url;
  if (!u || u.username || u.password || u.port) return false;
  return u.protocol === 'chrome-extension:' && u.hostname === 'mhjfbmdgcfjbbpaeojofohoefgiehjai' ||
    u.protocol === 'chrome:' && u.hostname === 'resources';
}
module.exports = { SHELL, webURL, command, testProfile, webPreferences, pdfViewer };
