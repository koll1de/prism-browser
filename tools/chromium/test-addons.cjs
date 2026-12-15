'use strict';
// Temporary entry point for an isolated, packaged copy of Prism. No live
// store, user browser profile, user image, or untrusted extension is used.
const { app, BrowserWindow, session, protocol, ipcMain, net } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');
const { SHELL, webPreferences, command } = require('./policy.cjs');
const { shellResources } = require('./shell.cjs');
const { installPrivacyHeaders } = require('./privacy-headers.cjs');
const { installShield } = require('./shield.cjs');
const { extensionManager } = require('./extensions.cjs');
const profile = fs.mkdtempSync(path.join(__dirname, 'addons-'));
const report = path.join(__dirname, 'addons.txt');
fs.writeFileSync(report, 'Starting isolated add-on checks\n');
const log = message => fs.appendFileSync(report, message + '\n');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.enableSandbox();
app.disableHardwareAcceleration();
for (const flag of ['disable-background-networking', 'disable-component-update',
  'disable-sync', 'disable-breakpad', 'no-proxy-server']) app.commandLine.appendSwitch(flag);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('force-device-scale-factor', '1');
protocol.registerSchemesAsPrivileged([{
  scheme: 'prism-ui', privileges: { standard:true, secure:true, stream:true, supportFetchAPI:true },
}]);

function finish(error) {
  log(error ? String(error.stack || error) : 'PASS');
  app.exit(error ? 1 : 0);
}
async function eventually(check, reason) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return;
    await wait(50);
  }
  assert.fail(reason);
}
function fixture() {
  const dir = path.join(profile, 'fixture');
  fs.mkdirSync(dir);
  const key = crypto.generateKeyPairSync('ec', { namedCurve:'prime256v1' }).publicKey
    .export({ type:'spki', format:'der' });
  const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 32)
    .replace(/./g, c => String.fromCharCode(97 + parseInt(c, 16)));
  const manifest = {
    manifest_version:3, name:'Prism local fixture', version:'1.0', key:key.toString('base64'),
    content_scripts:[{ matches:['http://127.0.0.1/*'], js:['test.js'], run_at:'document_end' }],
    action:{ default_popup:'popup.html' },
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, 'test.js'), 'document.documentElement.dataset.addon=chrome.runtime.id;');
  fs.writeFileSync(path.join(dir, 'popup.html'), '<title>Prism local popup</title><script src="test.js"></script>');
  return { dir, id, manifest };
}
function hidden(ses, preload) {
  return new BrowserWindow({
    width:1220, height:800, frame:false, show:false,
    webPreferences:{...webPreferences, session:ses, offscreen:true, backgroundThrottling:false,
      ...(preload ? {preload:path.join(__dirname, 'preload.cjs')} : {})},
  });
}

// Make a real PNG File without touching the file picker. The largely uniform
// upper sky lets the screenshots measure the toolbar and sidebar tint against
// an unobstructed area of the same wallpaper.
async function landscape() {
  const c = document.createElement('canvas');
  c.width = 1220;
  c.height = 800;
  const ctx = c.getContext('2d');
  const sky = ctx.createLinearGradient(0,0,0,800);
  for (const [stop,color] of [[0,'#546bb7'],[.36,'#546bb7'],[.52,'#9b69b0'],[.66,'#ff9b80'],
    [.73,'#ffd895'],[1,'#744fb7']]) sky.addColorStop(stop,color);
  ctx.fillStyle = sky;
  ctx.fillRect(0,0,1220,800);
  for (let i=0; i<114; i++) {
    ctx.fillStyle = i%3 ? '#ffffff66' : '#ffffffdd';
    ctx.fillRect(i*391 % 1220, i*i*31 % 357, i%4 ? 1 : 2, i%4 ? 1 : 2);
  }
  const glow = ctx.createRadialGradient(972,447,52,972,447,310);
  glow.addColorStop(0,'#ffd8b397');
  glow.addColorStop(1,'#fba58d00');
  ctx.fillStyle = glow;
  ctx.fillRect(0,0,1220,800);
  ctx.fillStyle = '#fff1bb';
  ctx.beginPath();
  ctx.arc(972,447,62,0,Math.PI*2);
  ctx.fill();
  for (const [color,points] of [
    ['#80579a',[485,388,461,421,511,490,534,470,522,469,535,470,414]],
    ['#503978',[559,475,540,497,602,581,535,584,561,608,565,493,576]],
    ['#302954',[510,550,619,581,644,655,642,679,641,684,601,553,512]],
    ['#15203e',[592,635,658,690,676,738,768,716,734,696,682,634,611]],
  ]) {
    ctx.beginPath();
    ctx.moveTo(0,800);
    points.forEach((y,i) => ctx.lineTo(i*1220/12,y));
    ctx.lineTo(1220,800);
    ctx.fillStyle = color;
    ctx.fill();
  }
  const data = new DataTransfer();
  const blob = await new Promise(resolve => c.toBlob(resolve,'image/png'));
  data.items.add(new File([blob],'local-dusk.png',{type:'image/png'}));
  const input = document.querySelector('#wallFile');
  input.files = data.files;
  input.dispatchEvent(new Event('change',{bubbles:true}));
}
async function capture(wc, label) {
  await wait(750);
  const image = await wc.capturePage();
  assert.ok(!image.isEmpty(), 'Empty capture ' + label);
  const file = 'home-' + label + '.png';
  fs.writeFileSync(path.join(__dirname,file), image.resize({width:915,quality:'best'}).toPNG());
  log('Captured ' + file);
  return image;
}
function brightness(image, left, top, right, bottom) {
  const {width,height} = image.getSize(), buffer = image.toBitmap();
  const samples = [];
  for (let y=Math.floor(top*height); y<bottom*height; y+=2) {
    for (let x=Math.floor(left*width); x<right*width; x+=2) {
      const i = 4*(y*width+x);
      samples.push((buffer[i]+buffer[i+1]+buffer[i+2])/3);
    }
  }
  return Math.round(samples.sort((a,b) => a-b)[Math.floor(samples.length/2)]);
}
// A single backdrop split through the glyphs catches unwanted isolation
// on any of the clock's ancestors. Computed blend mode alone cannot.
async function checkClock(wc,run) {
  const [cut,...rows]=await run(`(()=>{
    const r=$('.timeblock').getBoundingClientRect();
    const x=(r.left+r.right)/2;
    $('#wallCurrent').style.backgroundImage='linear-gradient(90deg,black '+x+'px,white '+x+'px)';
    return [x/innerWidth,...['#clock','#dateText'].map(id=>{
      const b=$(id).getBoundingClientRect();
      return [b.left/innerWidth,b.right/innerWidth,b.top/innerHeight,b.bottom/innerHeight];
    })];
  })()`);
  const image=await capture(wc,'inverted');
  await run("$('#wallCurrent').style.backgroundImage='none';void 0");
  const {width,height}=image.getSize(), data=image.toBitmap();
  for (const [left,right,top,bottom] of rows) {
    let light=0,dark=0;
    for(let y=Math.ceil(top*height);y<bottom*height;y++) {
      for(let x=Math.ceil(left*width);x<right*width;x++) {
        const i=4*(y*width+x);
        const gray=(data[i]+data[i+1]+data[i+2])/3;
        if(x<cut*width-2 && gray>165)light++;
        if(x>cut*width+2 && gray<90)dark++;
      }
    }
    const minimum=(right-left)*width*(bottom-top)*height*.015;
    assert.ok(light>minimum&&dark>minimum,'Missing light or dark clock strokes');
  }
  log('The time and date invert across a split wallpaper');
}
async function checkHome(wc) {
  const run = script => wc.executeJavaScript(script);
  const settings = () => run("closePops();$('#menuBtn').click();$('#menuP [data-panel=customP]').click();!$('#customP').hidden");
  const close = () => run('closePops();void 0');
  const custom = () => run("$('#win').matches('.atHome[data-wall=custom]') && $('#home')?.dataset.wall==='custom' && " +
    "prefs.wall==='custom' && $('#wallCurrent').style.backgroundImage.includes('data:image/webp') && " +
    "JSON.parse(localStorage.getItem('prism.v1.settings'))?.wall==='custom'");
  const storedType = () => run("new Promise((resolve,reject)=>{const r=indexedDB.open('prism-wallpaper');" +
    "r.onerror=()=>reject(r.error);r.onsuccess=()=>{const d=r.result,t=d.transaction('pictures')," +
    "f=t.objectStore('pictures').get('home');t.oncomplete=()=>{d.close();resolve(f.result?.type||'')};" +
    "t.onabort=()=>{d.close();reject(t.error)}}})");
  await close();
  await capture(wc,'default');
  await checkClock(wc,run);
  assert.equal(await settings(),true,'Customize Home did not open');
  assert.equal(await run("$('#glassSettings').hidden"),true,'Black must keep its original finish');
  assert.deepEqual(await run("$$('#wallpapers button[data-wall]').map(b=>b.dataset.wall).sort()"),
    ['black','custom','plain','video']);
  await run("$('#wallpapers [data-wall=plain]').click()");
  await eventually(() => run("$('#win').matches('.atHome[data-wall=plain]')"),'Graphite wallpaper did not apply');
  assert.equal(await settings(),true);
  await run('(' + landscape.toString() + ')()');
  try { await eventually(custom,'The synthetic PNG was not applied and persisted'); }
  catch (error) {
    log('Import status ' + await run("$('#wallNote').textContent"));
    await capture(wc,'import-error');
    throw error;
  }
  assert.equal(await settings(),true);
  await eventually(() => run("!$('#wallActions').hidden && ['#changeWall','#removeWall'].every(id=>" +
    "$(id)?.getBoundingClientRect().height>0 && !$(id).disabled)"),'Image controls were not available after import');
  await capture(wc,'controls');
  assert.equal(await storedType(),'image/webp');
  assert.equal(await run("$('#glassSettings').hidden"),false);
  assert.equal(await run("getComputedStyle($('.jump')).cornerShape==='superellipse(2)'"),true);
  assert.equal(await run("getComputedStyle($('#qF')).cornerShape==='superellipse(2)'"),true);
  await close();
  await run("$('#newTab').click()");
  await eventually(custom,'The new Home tab did not inherit the custom wallpaper');
  const samples = [];
  for (const layout of ['vertical','horizontal']) {
    const side = layout === 'vertical';
    if (await run("$('#win').classList.contains('vertical')") !== side) {
      await run("$('#menuBtn').click();$('#menuP [data-action=layout]').click()");
    }
    const image = await capture(wc,layout);
    assert.equal(await run("$('#tabs').getAttribute('aria-orientation')"),layout);
    assert.equal(await run("(() => {const b=$('#homeWall').getBoundingClientRect();return b.left<=1&&b.top<=1&&" +
      "b.right>=innerWidth-1&&b.bottom>=innerHeight-1})()"),true,'Wallpaper does not span the window');
    // Both the outside of the prism and its hollow center should show the
    // bright sky. A black matte can survive even with a transparent button.
    const [x,y,w,h] = await run("(() => {const b=$('#crystal canvas').getBoundingClientRect();" +
      "return [b.left/innerWidth,b.top/innerHeight,b.width/innerWidth,b.height/innerHeight]})()");
    for (const [u,v] of [[.08,.08],[.92,.08],[.5,.57],[.08,.92],[.92,.92]]) {
      const value = brightness(image,x+w*(u-.02),y+h*(v-.02),x+w*(u+.02),y+h*(v+.02));
      assert.ok(value>45,layout+' Home logo obscured the wallpaper at '+[u,v]);
    }
    assert.equal(await run("!!$('#wallLight')"),await run('movingAllowed()'));
    const center = brightness(image,.23,.27,.29,.34);
    const top = brightness(image,.33,.007,.80,.034);
    const left = brightness(image,.03,.27,.14,.34);
    samples.push({side,center,top,left});
    log(layout + ' wallpaper brightness ' + JSON.stringify({center,top,left}));
  }
  const adjust = (key,value) => run(`(() => {
    const slider=$('#${key}');
    slider.value=${value};
    slider.dispatchEvent(new Event('input',{bubbles:true}));
    return [slider.getAttribute('aria-valuetext'),slider.parentElement.querySelector('output').value];
  })()`);
  assert.equal(await settings(),true);
  assert.deepEqual(await adjust('frameOpacity',100),['100%','100%']);
  assert.deepEqual(await adjust('buttonOpacity',0),['0%','0%']);
  await close();
  const opaque = await capture(wc,'solid-frame');
  assert.ok(brightness(opaque,.33,.007,.80,.034)<2,'Opaque frame still shows the wallpaper');
  const clearButtons = () => run("['#qF','.jump','#selection','#newTab','#layout'].every(selector=>{" +
    "const css=getComputedStyle($(selector));return css.backgroundImage==='none' && " +
    "css.backgroundColor.endsWith(', 0)') && css.opacity==='1'})");
  assert.equal(await clearButtons(),true,'Transparent backgrounds must preserve the controls');
  assert.equal(await settings(),true);
  assert.deepEqual(await adjust('frameOpacity',0),['0%','0%']);
  assert.deepEqual(await adjust('buttonOpacity',100),['100%','100%']);
  await close();
  const clear = await capture(wc,'clear-frame');
  assert.ok(brightness(clear,.33,.007,.80,.034)>45,'Clear frame still darkens the sky');
  assert.equal(await run("getComputedStyle($('.jump')).backgroundColor.startsWith('rgb(')"),true);
  assert.equal(await settings(),true);
  await adjust('buttonOpacity',0);
  await wc.loadURL(SHELL);
  await eventually(custom,'Wallpaper selection did not survive reloading the shell');
  const restored = await capture(wc,'restored');
  assert.deepEqual(await run("[prefs.frameOpacity,prefs.buttonOpacity]"),[0,0]);
  assert.equal(await clearButtons(),true,'Zero opacity was lost on reload');
  assert.ok(brightness(restored,.23,.27,.29,.34)>45,'No wallpaper pixels after reload');
  await run("$('#q').value='glass clock';$('#qF').requestSubmit();void 0");
  await eventually(()=>run("!!$('.nativeHole') && !$('#home') && $('#win').dataset.wall==='custom'"),
    'Search replaced the customized frame');
  const results=await capture(wc,'search');
  assert.ok(brightness(results,.33,.007,.80,.034)>45,'Wallpaper disappeared from the tab strip');
  assert.equal(await run("getComputedStyle($('#omniF')).backgroundColor.endsWith(', 0)')"),true);
  assert.equal(await settings(),true);
  await adjust('frameOpacity',100);
  await close();
  const changed=await capture(wc,'search-opaque');
  assert.ok(brightness(changed,.33,.007,.80,.034)<2,'Changing frame opacity on a website failed');
  await adjust('frameOpacity',0);
  await run("$('#back').click()");
  await eventually(custom,'The customized Home did not return after search');
  log('Wallpaper and opacity follow the search and back navigation');
  assert.equal(await settings(),true);
  await run("$('#removeWall').click()");
  await eventually(() => run("prefs.wall!=='custom' && $('#win').dataset.wall!=='custom' && " +
    "getLocal('settings',{}).wall!=='custom'"),'Wallpaper removal did not clear the selection');
  assert.equal(await run("!!$('#wallLight')"),false,'Light remained over the preset');
  assert.equal(await run("$('#glassSettings').hidden"),true);
  await close();
  await wc.loadURL(SHELL);
  await wait(750);
  assert.equal(await run("prefs.wall!=='custom' && $('#home').dataset.wall!=='custom'"),true);
  assert.equal(await settings(),true);
  assert.equal(await run("$('#wallActions').hidden"),true,'Removed image was still available after reload');
  assert.equal(await storedType(),'','Wallpaper image remained in local storage after removal');
  await close();
  for (const {side,center,top,left} of samples) {
    assert.ok(center>45,'Custom wallpaper did not reach the Home view');
    assert.ok(top>1 && top<center-5,'Top toolbar must darken the wallpaper without obscuring it');
    if (side) assert.ok(left>1 && left<center-5,'Vertical sidebar must darken the wallpaper without obscuring it');
  }
  log('Full-window wallpaper import, both layouts, edge tint, reload and removal passed');
}

async function checkControls(ses, id) {
  ses.webRequest.onBeforeRequest((req, done) => done({cancel:req.url !== SHELL && !req.url.startsWith('data:')}));
  shellResources({session:ses, net, directory:__dirname});
  const win = hidden(ses, true);
  const wc = win.webContents;
  const run = script => wc.executeJavaScript(script);
  const seen = [];
  ipcMain.on('prism:ui', (event, raw) => {
    if (event.sender === wc && event.senderFrame === wc.mainFrame && event.senderFrame.url === SHELL) {
      // Exercise the real validation, but never forward any actions.
      const clean = command(raw);
      if (clean) seen.push(clean);
    }
  });
  const sent = (cmd, action) => seen.find(m => m.cmd === cmd && m.action === action);
  await win.loadURL(SHELL);
  await eventually(() => sent('ready'), 'The protected shell did not initialize');
  const send = msg => wc.send('prism:event', msg);
  send({evt:'net', systemDns:true});
  await run("$('#extensionsBtn').click()");
  assert.equal(await run("$('#extensionsP').hidden"), false);
  send({evt:'extensions', items:[], busy:false, message:''});
  const input = 'https://chromewebstore.google.com/detail/fixture/' + id;
  await run("(() => {const e=$('#extensionInput');e.value=" + JSON.stringify(input) +
    ";e.dispatchEvent(new Event('input',{bubbles:true}));$('#extensionInstall').click()})()");
  await eventually(() => sent('extensions','install'), 'No extension install command');
  assert.equal(sent('extensions','install').input, input);
  const item = {id, name:'Local <b>fixture</b>', version:'1.0', enabled:true, popup:true};
  send({evt:'extensions', items:[item], busy:false, message:'Fixture ready'});
  await eventually(() => run("$('#extensionRows').textContent.includes('Local <b>fixture</b>')"),
    'Extension name was not rendered as plain text');
  for (const [label,action] of [['Open','popup'],['Disable','disable'],['Enable','enable'],['Remove','remove']]) {
    const selector = "$$('#extensionRows button').find(b => b.textContent.trim()==='" + label + "')";
    await eventually(() => run('!!' + selector), 'Missing extension button ' + label);
    await run(selector + '.click()');
    await eventually(() => sent('extensions',action), 'Missing extension command ' + action);
    assert.equal(sent('extensions',action).id, id);
    if (action === 'disable') send({evt:'extensions',items:[{...item,enabled:false}],busy:false});
  }
  log('Store submission, safe rendering and extension controls passed with mock replies');
  let homeFailure;
  try { await checkHome(wc); }
  catch (error) {
    log('Home regression ' + error.stack);
    homeFailure = error;
    await wc.loadURL(SHELL);
  }
  await run("go('web','http://127.0.0.1:39147/');void 0");
  assert.equal(await run("$('#win').classList.contains('atHome')"),false);
  send({evt:'fullscreen',on:true});
  await eventually(() => run("!$('#fullBar').hidden && $('#exitFull').getBoundingClientRect().height>0"),
    'No visible full-screen exit control');
  assert.equal(await run("$('#fullBar').getBoundingClientRect().height"),36);
  await run("$('#exitFull').click()");
  await eventually(() => sent('window','fullscreen'),'Exit button did not ask Prism to leave full screen');
  send({evt:'fullscreen',on:false});
  await eventually(() => run("$('#fullBar').hidden"),'Full-screen exit bar remained visible');
  log('Persistent full-screen exit control passed with mock replies');
  if (homeFailure) throw homeFailure;
}

async function checkRuntime(shellSession, {dir, id, manifest}) {
  const server = require('node:http').createServer((_req,res) => {
    res.setHeader('Content-Type','text/html');
    res.setHeader('Cache-Control','no-store');
    res.end('<title>Local content script test</title><p>Loopback</p>');
  });
  await new Promise((ok,fail) => server.once('error',fail).listen(0,'127.0.0.1',ok));
  const url = 'http://127.0.0.1:' + server.address().port + '/';
  const ses = session.fromPartition('persist:prism-test-web');
  await installPrivacyHeaders(ses);
  const page = hidden(ses);
  let popup;
  const events = [];
  // The verifier and virus scanner have independent offline tests. Only
  // a fixed, self-authored fixture can enter this isolated integration run.
  const manager = extensionManager({
    session:ses, directory:__dirname, root:path.join(profile,'Extensions'),
    online:() => true, emit:message => events.push(message), scanner:{verified:true},
    download:async requested => {
      assert.equal(requested, id);
      return Buffer.from('Prism local fixture');
    },
    extract:async (bytes,requested,destination) => {
      assert.equal(requested, id);
      assert.equal(bytes.toString(), 'Prism local fixture');
      fs.cpSync(dir, destination, {recursive:true, errorOnExist:true, force:false});
      return {id, manifest, files:fs.readdirSync(dir).length, sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
    },
    scan:async folder => fs.readdirSync(folder).length,
    confirm:async () => true,
    openPopup:({id:requested, url:address}) => {
      assert.equal(requested, id);
      assert.equal(address, 'chrome-extension://' + id + '/popup.html');
      popup = hidden(ses);
      return popup.webContents;
    },
  });
  const shield = installShield({
    session:ses, online:() => true, emit() {},
    allowExtension:manager.allowExtension,
    getSource:view => view === page.webContents.id ? {tab:1,url} : undefined,
    send(msg) {
      if (msg.cmd !== 'check' || msg.url !== url) return false;
      queueMicrotask(() => shield.decision({id:msg.id, block:null}));
      return true;
    },
  });
  const marker = win => win.webContents.executeJavaScript('document.documentElement.dataset.addon || ""');
  async function checkInjection() {
    // Electron can finish loading the extension before Chromium has
    // registered the static content script for the next navigation.
    for (let attempt = 0; attempt < 3; attempt++) {
      await page.loadURL(url);
      if (await marker(page) === id) return;
      await wait(180);
    }
    assert.equal(await marker(page), id, 'Local MV3 content script did not run');
  }
  try {
    await manager.restore();
    await manager.handle({cmd:'extensions', action:'install', input:id});
    assert.equal(ses.extensions.getExtension(id)?.id, id, 'Fixture did not install. ' + events.at(-1)?.message);
    await checkInjection();
    assert.equal(await page.webContents.executeJavaScript('typeof window.prismHost'), 'undefined');
    assert.equal(shellSession.extensions.getAllExtensions().length, 0);
    log('MV3 content script ran on loopback with the expected ID and separate shell session');
    await manager.handle({cmd:'extensions', action:'popup', id});
    assert.ok(popup, 'Popup did not open. ' + events.at(-1)?.message);
    assert.equal(popup.webContents.getURL(), 'chrome-extension://' + id + '/popup.html', events.at(-1)?.message);
    await eventually(async () => await marker(popup) === id, 'Local popup script did not run');
    assert.equal(await popup.webContents.executeJavaScript('typeof window.prismHost'), 'undefined');
    log('Extension popup loaded with no Prism preload');
    popup.destroy();
    await manager.handle({cmd:'extensions', action:'disable', id});
    assert.ok(!ses.extensions.getExtension(id));
    await page.loadURL(url);
    assert.equal(await marker(page), '', 'Script remained active after disable and reload');
    await manager.handle({cmd:'extensions', action:'enable', id});
    assert.ok(ses.extensions.getExtension(id));
    await checkInjection();
    log('Extension disable and enable passed on reload');
    await manager.handle({cmd:'extensions', action:'remove', id});
    assert.ok(!ses.extensions.getExtension(id));
    await page.loadURL(url);
    assert.equal(await marker(page), '', 'Script remained active after removal and reload');
    log('Removing the extension stopped injection on reload');
  } finally {
    shield.close();
    manager.close();
    if (popup && !popup.isDestroyed()) popup.destroy();
    page.destroy();
    server.close();
    server.closeAllConnections();
  }
}
setTimeout(() => finish(Error('Add-on check timed out')), 40000);
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((req,done) => done({cancel:!req.url.startsWith('data:')}));
  const note = new BrowserWindow({width:430, height:140, show:false, resizable:false,
    autoHideMenuBar:true, webPreferences:{...webPreferences}});
  await note.loadURL('data:text/html,' + encodeURIComponent('<title>Prism local checks</title>' +
    '<body style="color:#e6edff;background:#11141c;font:16px Segoe UI;padding:16px">' +
    'Testing Prism Home and extensions locally.<br><small>This window closes automatically.</small></body>'));
  note.showInactive();
  const local = fixture();
  const shell = session.fromPartition('persist:prism-test-shell');
  const failures = [];
  try { await checkControls(shell, local.id); } catch (error) { failures.push(error.stack); }
  try { await checkRuntime(shell, local); } catch (error) { failures.push(error.stack); }
  if (failures.length) throw Error(failures.join('\n'));
}).then(() => finish(), finish);
