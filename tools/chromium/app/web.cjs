'use strict';

// A normal Chrome user agent for the same engine version. Nothing in it
// identifies Prism or Electron, so sites treat Prism like Chrome on Windows.
const major = String(process.versions.chrome || '140').split('.')[0];
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/' + major + '.0.0.0 Safari/537.36';

// Allowed without asking, as in other browsers.
const ALWAYS = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock']);
// Asked once per site while Prism is open. Everything else is refused,
// including cross-site cookie access (storage-access), USB, serial and HID.
const ASK = new Map([
  ['media', 'your camera or microphone'], ['geolocation', 'your location'],
  ['notifications', 'to show notifications'], ['clipboard-read', 'to read your clipboard'],
]);

function originOf(address) {
  const u = URL.parse(address || '');
  return u && ['http:', 'https:'].includes(u.protocol) ? u.origin : '';
}

function webPermissions({session, dialog, win}) {
  const answers = new Map(), waiting = new Map();
  const what = (permission, details) => {
    if (permission !== 'media') return ASK.get(permission);
    const types = details?.mediaTypes || [];
    if (types.includes('video') && types.includes('audio')) return 'your camera and microphone';
    if (types.includes('video')) return 'your camera';
    if (types.includes('audio')) return 'your microphone';
    return ASK.get(permission);
  };
  async function ask(origin, permission, details) {
    const key = origin + ' ' + permission;
    if (answers.has(key)) return answers.get(key);
    if (waiting.has(key)) return waiting.get(key);
    const question = (async () => {
      if (win.isDestroyed()) return false;
      const {response} = await dialog.showMessageBox(win, {
        type:'question', title:'Prism', noLink:true, defaultId:0, cancelId:0,
        message:new URL(origin).host + ' wants ' + what(permission, details),
        detail:'Prism remembers your answer for this site until you close the browser.',
        buttons:['Block', 'Allow'],
      });
      const allowed = response === 1;
      answers.set(key, allowed);
      return allowed;
    })().finally(() => waiting.delete(key));
    waiting.set(key, question);
    return question;
  }
  const NAMES = {media:'Camera or microphone', geolocation:'Location', notifications:'Notifications',
    'clipboard-read':'Clipboard'};
  // The answers given for one site, for the shield panel.
  function list(address) {
    const origin = originOf(address);
    return !origin ? [] : [...answers].filter(([key]) => key.startsWith(origin + ' '))
      .map(([key, allowed]) => ({name:NAMES[key.slice(origin.length + 1)] || 'Other', allowed}));
  }
  // Forget the answers, so the site has to ask again.
  function reset(address) {
    const origin = originOf(address);
    if (origin) for (const key of [...answers.keys()]) if (key.startsWith(origin + ' ')) answers.delete(key);
  }
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (ALWAYS.has(permission)) return callback(true);
    const origin = originOf(details?.requestingUrl || wc?.getURL?.());
    if (!origin || !ASK.has(permission) || (permission === 'media' && !details?.mediaTypes?.length)) {
      return callback(false);
    }
    ask(origin, permission, details).then(callback, () => callback(false));
  });
  session.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    if (ALWAYS.has(permission)) return true;
    const origin = originOf(requestingOrigin) || originOf(wc?.getURL?.());
    return answers.get(origin + ' ' + permission) === true;
  });
  session.setDevicePermissionHandler(() => false);
  // Screen sharing needs a source picker, which Prism does not have yet.
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  return {list, reset, clear:() => answers.clear()};
}

// Links that open another app. Only these well-known kinds are offered,
// and only after a question. Any other scheme is refused, because Windows
// handlers such as ms-msdt: have been used to run code from a web page.
const WEB = new Set(['http:', 'https:', 'about:', 'blob:', 'data:', 'javascript:', 'chrome-extension:']);
const APPS = new Set(['mailto', 'tel', 'sms', 'spotify', 'discord', 'steam', 'tg', 'magnet',
  'zoommtg', 'msteams', 'roblox', 'roblox-player']);

function externalLinks({dialog, win, open}) {
  let busy = false;
  return function external(address, t) {
    const u = URL.parse(address || '');
    if (!u || WEB.has(u.protocol)) return false;
    const scheme = u.protocol.slice(0, -1);
    if (!APPS.has(scheme.toLowerCase()) || address.length > 2048 || /[\u0000-\u0020"<>\\^`{|}]/.test(address)) return true;
    if (busy || win.isDestroyed()) return true;
    busy = true;
    const site = URL.parse(t?.url || '')?.host || 'This site';
    dialog.showMessageBox(win, {
      type:'question', title:'Prism', noLink:true, defaultId:0, cancelId:0,
      message:site + ' wants to open a ' + scheme + ': link in another app',
      detail:address.slice(0, 300), buttons:['Cancel', 'Open'],
    }).then(({response}) => { if (response === 1) return open(address); })
      .catch(() => {}).finally(() => { busy = false; });
    return true;
  };
}

module.exports = {CHROME_UA, webPermissions, externalLinks, originOf};
