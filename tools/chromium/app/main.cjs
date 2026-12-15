'use strict';
// Collect startup stages only for the isolated loopback test. Never log web
// requests, addresses, user profiles or console output from a browsing session.
const testing = !!(process.env.PRISM_BENCHMARK_PROFILE && process.env.PRISM_BENCHMARK_URL);
function stage(message) {
  if (testing) process.stderr.write('[Prism test] ' + message + '\n');
}
if (testing) {
  process.on('uncaughtException', error => {
    stage(String(error.stack || error).slice(0, 1500));
    process.exit(1);
  });
  stage('main process started');
}
const { app, BrowserWindow, WebContentsView, Menu, session, ipcMain, protocol, net, dialog, clipboard, screen, shell: desktop } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { command, testProfile, SHELL, webPreferences } = require('./policy.cjs');
const { startCore } = require('./core.cjs');
const { createViews } = require('./views.cjs');
const { createSoundCloudOutput } = require('./soundcloud-player.cjs');
const { shellResources } = require('./shell.cjs');
const { installDownloads } = require('./downloads.cjs');
const { installVideoMenu } = require('./video-menu.cjs');
const { installShield } = require('./shield.cjs');
const { installPrivacyHeaders } = require('./privacy-headers.cjs');
const { extensionManager } = require('./extensions.cjs');
const { createPageMenu } = require('./page-menu.cjs');
const { webPermissions, externalLinks, CHROME_UA } = require('./web.cjs');
const probes = require('./probes.json');

const directory = path.dirname(process.execPath);
const test = testProfile(process.env.PRISM_BENCHMARK_PROFILE, process.env.PRISM_BENCHMARK_URL);
const benchmark = test?.url ?? null;
stage('profile validated');
const profile = test?.profile || path.join(process.env.LOCALAPPDATA || app.getPath('appData'), 'Prism Chromium');
const data = path.join(profile,'Browser');
fs.mkdirSync(data, {recursive:true});
app.setPath('userData', data);
app.setPath('sessionData', data);
app.enableSandbox();
// Look like a normal Chrome on Windows. The default Electron string makes
// Google, SoundCloud and other sign-ins refuse the browser as "not secure".
app.userAgentFallback = CHROME_UA;
protocol.registerSchemesAsPrivileged([{
  scheme:'prism-ui', privileges:{standard:true, secure:true, stream:true, supportFetchAPI:true},
}]);

// Keep application background networking and crash reporting off. Page
// traffic and the explicit, public filter-list downloads are separate.
for (const flag of ['disable-background-networking','disable-component-update','disable-domain-reliability',
  'disable-client-side-phishing-detection','disable-sync','disable-default-apps','disable-breakpad',
  'dns-prefetch-disable','no-pings','no-default-browser-check','no-first-run']) app.commandLine.appendSwitch(flag);
// Calls (Discord, Meet) work, but pages cannot read local network addresses.
app.commandLine.appendSwitch('force-webrtc-ip-handling-policy','default_public_interface_only');
app.commandLine.appendSwitch('disable-features', [
  'MediaRouter','DialMediaRouteProvider','OptimizationHints','OptimizationGuideModelDownloading',
  'Translate','AutofillServerCommunication','InterestFeedContentSuggestions','PrivacySandboxAdsAPIs',
  'BrowsingTopics','InterestGroupStorage','Fledge','AttributionReportingCrossAppWeb','FedCm',
  'SpeculationRulesPrefetchProxy','Prerender2','NetworkTimeServiceQuerying','Reporting','NetworkErrorLogging',
].join(','));
if (benchmark) {
  app.commandLine.appendSwitch('no-proxy-server');
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

function restrict(ses, trusted) {
  const grant = (wc, permission) => trusted && permission === 'clipboard-sanitized-write' &&
    wc && !wc.isDestroyed() && wc.getURL() === SHELL;
  ses.setPermissionRequestHandler((wc, permission, callback) => callback(!!grant(wc,permission)));
  ses.setPermissionCheckHandler((wc, permission) => !!grant(wc,permission));
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_,callback) => callback({}));
}

let win, exiting = false;
function fail(error) {
  if (exiting) return;
  if (benchmark) stage(error instanceof Error ? error.stack : 'startup or companion failure');
  if (!benchmark) dialog.showErrorBox('Prism', 'The browser or its protection service could not start or stopped unexpectedly. Reopen Prism to try again.');
  app.quit();
}

function open() {
  stage('app ready');
  Menu.setApplicationMenu(null);
  let systemDns = false, doh = false;
  if (!benchmark) {
    try {
      // Encrypted DNS through Quad9 (non-profit, no logging of IPs), so the
      // router and internet provider can't read which sites are looked up.
      // Falls back to Windows DNS only if Quad9 can't be reached.
      app.configureHostResolver({enableBuiltInResolver:true, secureDnsMode:'automatic',
        secureDnsServers:['https://dns.quad9.net/dns-query']});
      doh = true;
    } catch {
      try {
        app.configureHostResolver({enableBuiltInResolver:false, secureDnsMode:'off'});
        systemDns = true;
      } catch { /* Report unconfirmed DNS in the Network panel. */ }
    }
  }
  const shellSession = session.fromPartition('persist:prism-shell');
  const pages = session.fromPartition('persist:prism-web');
  restrict(shellSession, true);
  pages.setUserAgent(CHROME_UA);
  pages.registerPreloadScript?.({type:'frame', id:'prism-page', filePath:path.join(__dirname,'page-preload.cjs')});
  installPrivacyHeaders(pages);
  // Only the trusted session registers this scheme. There is no file
  // navigation, navigation to the interface from a site, or shared preload.
  const resources = shellResources({session:shellSession, net, directory:__dirname});
  win = new BrowserWindow({
    title:'Prism', icon:path.join(directory,'Prism.ico'), frame:false, show:false,
    width:1280, height:820, minWidth:360, minHeight:480, backgroundColor:'#090a0d',
    webPreferences:{...webPreferences, session:shellSession, preload:path.join(__dirname,'preload.cjs')},
  });
  const shell = win.webContents;
  if (benchmark) {
    app.on('web-contents-created', (_, wc) => {
      stage('web view created');
      wc.on('did-fail-load', (_, code) => stage('fixture navigation error ' + code));
      wc.on('did-finish-load', () => stage('fixture loaded'));
      wc.on('render-process-gone', (_, info) => stage('fixture renderer ' + info.reason));
    });
    shell.on('preload-error', (_, file, error) => stage('preload error ' + error.message));
    shell.on('did-fail-load', (_, code) => stage('shell navigation error ' + code));
    shell.on('did-finish-load', () => stage('interface loaded'));
    shell.on('console-message', e => {
      if (e.level === 'error') stage('interface line ' + e.lineNumber + ' ' + String(e.message).slice(0, 240));
    });
  }
  shell.setWindowOpenHandler(() => ({action:'deny'}));
  for (const event of ['will-redirect','will-attach-webview']) {
    shell.on(event, e => e.preventDefault());
  }
  shell.on('will-frame-navigate', event => {
    if (!event.isMainFrame || event.url !== SHELL || ready) event.preventDefault();
  });
  shell.on('render-process-gone', fail);
  let connected = true, ready = false;
  const online = () => connected && !exiting;
  function emit(msg) {
    if (!exiting && ready && !shell.isDestroyed()) shell.send('prism:event',msg);
  }
  const core = startCore(directory, msg => {
    switch (msg.evt) {
      case 'decision': return shield.decision(msg);
      case 'lists': return shield.lists(msg);
      case 'reserved': return downloads.reserved(msg);
      case 'preview': return emit(resources.preview(msg));
      case 'media': case 'mediaError': case 'filters': case 'download': return emit(msg);
    }
  }, fail);
  const {send} = core;
  async function confirm(message,detail,accept) {
    if (exiting || win.isDestroyed()) return false;
    const result = await dialog.showMessageBox(win,{type:'question',title:'Prism',message,detail,
      buttons:['Cancel',accept],defaultId:0,cancelId:0,noLink:true});
    return !exiting && result.response === 1;
  }
  function openPopup({id,url}) {
    const popup = new BrowserWindow({parent:win,width:430,height:580,show:false,autoHideMenuBar:true,
      title:'Prism extension (' + id + ')', webPreferences:{...webPreferences,session:pages}});
    const wc = popup.webContents;
    popup.on('page-title-updated',e => e.preventDefault());
    wc.setWindowOpenHandler(() => ({action:'deny'}));
    for (const event of ['will-redirect','will-attach-webview']) wc.on(event,e => e.preventDefault());
    wc.on('will-frame-navigate',e => { if (!e.isMainFrame || e.url !== url) e.preventDefault(); });
    wc.once('did-finish-load',() => { if (!exiting && !popup.isDestroyed()) popup.show(); });
    return wc;
  }
  const extensions = !benchmark && extensionManager({session:pages,root:path.join(profile,'Extensions'),
    directory,scanner:core.scanner,online,emit,confirm,openPopup});
  const videoMenu = !benchmark && {Menu,clipboard,dialog,app,
    notify:message=>emit({evt:'videoNote',message}),saveAs:args=>downloads.saveAs(args)};
  const soundCloud = !benchmark && process.platform==='win32' && createSoundCloudOutput({
    win, directory, notify:videoMenu.notify,
    scale:()=>screen.getDisplayMatching(win.getBounds()).scaleFactor,
    request:(owner,request,callback)=>shield.playerRequest(owner,request,callback),
  });
  if (benchmark) restrict(pages, false);
  else webPermissions({session:pages, dialog, win});
  const views = createViews({win, BrowserWindow, WebContentsView, session:pages, videoMenu, soundCloud,
    pageMenu:videoMenu ? createPageMenu({Menu, clipboard}) : null,
    external:benchmark ? null : externalLinks({dialog, win, open:url => desktop.openExternal(url)}),
    leave:benchmark ? null : t => !win.isDestroyed() && dialog.showMessageBoxSync(win, {
      type:'question', title:'Prism', noLink:true, defaultId:1, cancelId:1,
      message:'Leave this page?', detail:'Changes you made on ' + (URL.parse(t.wc.getURL())?.host || 'this site') + ' may not be saved.',
      buttons:['Leave', 'Stay']}) === 0,
    playerSession:session.fromPartition('prism-now-playing'), send, emit, online, benchmark, probes});
  const options = {session:pages, send, emit, online, benchmark, getSource:views.getSource};
  // Start rejecting unsolicited shell downloads before the first navigation.
  const downloads = installDownloads({...options,shell});
  const shield = installShield({...options,
    getSource:id=>typeof id==='symbol' ? soundCloud.source(id) : views.requestSource(id),
    allowExtension:extensions.allowExtension});
  if (videoMenu) installVideoMenu({...videoMenu,wc:shell,win,preview:true,active:online});
  let startup;
  function pause() {
    connected = false;
    if (extensions) extensions.pause();
    core.scanner?.stop();
    resources.reset();
    shield.setOnline(false);
    downloads.setOnline(false);
    views.close();
    send({cmd:'vpn', on:false});
    // Stop subresources and service workers as well as visible views.
    pages.enableNetworkEmulation({offline:true});
    pages.closeAllConnections().catch(() => {});
  }

  ipcMain.on('prism:ui', (event, raw) => {
    if (exiting || event.sender !== shell || shell.isDestroyed() ||
        event.senderFrame !== shell.mainFrame || event.senderFrame.url !== SHELL) return;
    const msg = command(raw, benchmark);
    if (!msg) return;
    if (msg.cmd === 'ready') {
      if (ready) return;
      ready = true;
      stage('interface ready');
      clearTimeout(startup);
      emit({evt:'net',systemDns,doh,benchmark});
      if (extensions) extensions.handle({action:'list'});
      if (core.scanner && !benchmark) emit(core.scanner.status());
      send(msg);
      win.show();
      return;
    }
    if (msg.cmd === 'vpn') {
      if (connected === msg.on) return;
      if (!msg.on) return pause();
      pages.disableNetworkEmulation();
      connected = true;
      send(msg);
      shield.setOnline(true);
      downloads.setOnline(true);
      return;
    }
    if (!ready) return;
    switch (msg.cmd) {
      case 'extensions':
        extensions.handle(msg).catch(() => emit({evt:'extensions',items:[],message:'Extension operation failed.'}));
        break;
      case 'refresh_av':
        if (online() && !benchmark) core.scanner?.update(emit);
        else if (core.scanner) emit(core.scanner.status('failed'));
        break;
      case 'refresh_lists':
        if (online()) shield.refreshLists();
        break;
      case 'window':
        if (msg.action === 'fullscreen') views.toggleFull();
        if (msg.action === 'close') win.close();
        if (msg.action === 'min') win.minimize();
        if (msg.action === 'max') win.isMaximized() ? win.unmaximize() : win.maximize();
        break;
      case 'allow':
        shield.allow(msg.host, msg.allow);
        send(msg);
        break;
      case 'cancel_video': case 'open_download':
        send(msg);
        break;
      default:
        if (msg.cmd === 'stop_tiktok') resources.reset();
        views.handle(msg);
    }
  });

  function shutdown() {
    if (exiting) return;
    exiting = true;
    if (extensions) extensions.close();
    clearTimeout(startup);
    resources.reset();
    shield.close();
    downloads.close();
    views.close();
    core.close();
  }
  win.once('close',shutdown);
  app.once('before-quit',shutdown);
  stage('loading interface');
  // Load installed extensions before the restored tabs can navigate.
  Promise.resolve(extensions && extensions.restore()).then(() => {
    if (exiting) return;
    startup = setTimeout(() => { if (!ready) fail(); }, 30000);
    return win.loadURL(SHELL);
  }).catch(fail);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(open).catch(fail);
}
