'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const child = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {localScanner} = require('../tools/chromium/app/offline-av.cjs');
const {scanExtension} = require('../tools/chromium/app/scan-extension.cjs');

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'prism-ext-scan-'));
  const dir = path.join(tmp,'version'), av = path.join(tmp,'offline-av');
  const db = path.join(av,'db'), folder = path.join(tmp,'stage folder');
  const resources = path.join(dir,'resources'), app = path.join(resources,'app');
  const config = path.join(app,'offline-av.json');
  const nested = path.join(folder,'nested');
  const dirs = [dir,resources,app,av,path.join(av,'certs'),db,folder,nested];
  const written = new Set();
  for (const name of dirs) fs.mkdirSync(name);
  t.after(() => {
    for (const name of written) fs.rmSync(name,{force:true});
    for (const name of dirs.reverse()) fs.rmdirSync(name);
    fs.rmdirSync(tmp);
  });
  function write(file,text) {
    fs.writeFileSync(file,text);
    written.add(file);
    return createHash('sha256').update(text).digest('hex');
  }
  const helper = write(path.join(dir,'prism-core.exe'),'helper');
  const files = {};
  for (const name of ['clamscan.exe','freshclam.exe','freshclam.conf','libclamav.dll','certs/clamav.crt'])
    files[name] = write(path.join(av,name),name);
  write(config,JSON.stringify({helper,files}));
  const stamp = days => ('ClamAV-VDB:date:v:s:f:m:s:b:'+Math.floor(Date.now()/1000-days*86400)).padEnd(512);
  for (const name of ['daily.cvd','main.cvd','bytecode.cld']) write(path.join(db,name),stamp(1));
  const manifest = path.join(folder,'manifest.json'), text = path.join(nested,'tést.txt');
  const empty = path.join(nested,'empty.txt');
  write(manifest,'{}');
  write(text,'safe');
  write(empty,'');
  const clean = text+': OK\r\n'+empty+': Empty file\r\n'+manifest+': OK\r\n';
  const scanner = localScanner(dir,config);
  const exec = t.mock.method(child,'execFile',(cmd,args,opts,done) => done(null,clean,''));
  const run = signal => scanExtension(dir,scanner,folder,signal);
  return {run,exec,clean,dir,av,db,folder,text,stamp,write,scanner};
}

test('one offline directory scan confirms each matched result regardless of order',async t => {
  const {run,exec,av,db,folder} = fixture(t);
  const {signal} = new AbortController();
  assert.equal(await run(signal),3);
  assert.equal(exec.mock.callCount(),1);
  const [cmd,args,opts] = exec.mock.calls[0].arguments;
  assert.equal(cmd,path.join(av,'clamscan.exe'));
  assert.equal(opts.cwd,av);
  assert.equal(opts.shell,false);
  assert.equal(opts.windowsHide,true);
  assert.equal(opts.signal,signal);
  assert.ok(opts.timeout > 0 && opts.timeout < 300000);
  assert.equal(opts.env.CVD_CERTS_DIR,undefined);
  assert.equal(args.at(-1),folder);
  for (const flag of ['--official-db-only=yes','--database='+db,'--cvdcertsdir='+path.join(av,'certs'),
    '--recursive=yes','--fail-if-cvd-older-than=14','--alert-exceeds-max=yes','--alert-encrypted=yes',
    '--follow-file-symlinks=0','--follow-dir-symlinks=0']) assert.ok(args.includes(flag),flag);
});

test('missing scanner, changed binaries and stale, duplicate or missing definitions fail before launch',async t => {
  const {run,exec,dir,av,db,folder,write,stamp} = fixture(t);
  await assert.rejects(scanExtension(dir,null,folder),/verified offline/);
  await assert.rejects(scanExtension(dir,{verified:false},folder),/verified offline/);
  const daily = path.join(db,'daily.cvd'), duplicate = path.join(db,'daily.cld');
  write(daily,stamp(16));
  await assert.rejects(run(),/definitions/);
  write(daily,stamp(-1));
  await assert.rejects(run(),/definitions/);
  write(daily,stamp(1));
  write(duplicate,stamp(1));
  await assert.rejects(run(),/definitions/);
  fs.unlinkSync(duplicate);
  const main = path.join(db,'main.cvd');
  fs.unlinkSync(main);
  await assert.rejects(run(),/definitions/);
  write(main,stamp(1));
  write(path.join(av,'clamscan.exe'),'changed');
  await assert.rejects(run(),/verified offline/);
  assert.equal(exec.mock.callCount(),0);
});

test('detections, skips, duplicate lines, warnings, timeout and process failure never unlock installation',async t => {
  const {run,exec,text,clean} = fixture(t);
  const failures = [
    [{code:1},text+': Example FOUND\n','',/blocked/],
    [null,text+': Example FOUND\n',''],
    [null,'',''],
    [null,clean.slice(clean.indexOf('\n')+1),''],
    [null,clean+text+': OK\n',''],
    [null,clean.replace('Empty file','OK'),''],
    [null,'warning\n'+clean,''],
    [null,clean,'warning'],
    [{killed:true,signal:'SIGTERM'},clean,''],
    [Object.assign(new Error(text),{code:2}),clean,'']
  ];
  for (const [err,out,stderr,pattern] of failures) {
    exec.mock.mockImplementationOnce((cmd,args,opts,done) => done(err,out,stderr));
    await assert.rejects(run(),pattern || /could not verify/);
  }
});

test('untrusted staging paths, additional links, edits and new files are rejected',async t => {
  const {run,exec,clean,dir,scanner,folder,text,write} = fixture(t);
  await assert.rejects(scanExtension(dir,scanner,'relative'),/could not verify/);
  // Windows may disallow link creation in the test account.
  const {lstat} = fs.promises;
  for (const attributes of [{nlink:2}, {isFile:()=>false, isDirectory:()=>false}]) {
    const stat = t.mock.method(fs.promises,'lstat',async file => {
      const original = await lstat(file);
      return file === text ? Object.assign(original,attributes) : original;
    });
    try { await assert.rejects(run(),/could not verify/); }
    finally { stat.mock.restore(); }
  }
  assert.equal(exec.mock.callCount(),0);
  for (const file of [text,path.join(folder,'new.txt')]) {
    exec.mock.mockImplementationOnce((cmd,args,opts,done) => {
      write(file,'edit');
      done(null,clean,'');
    });
    await assert.rejects(run(),/could not verify/);
  }
});

test('cancellation before or during a scan returns AbortError without local paths',async t => {
  const {run,exec,clean} = fixture(t);
  await assert.rejects(run(AbortSignal.abort()),{name:'AbortError'});
  assert.equal(exec.mock.callCount(),0);
  const controller = new AbortController();
  exec.mock.mockImplementationOnce((cmd,args,opts,done) => {
    controller.abort();
    done(null,clean,'');
  });
  await assert.rejects(run(controller.signal),{name:'AbortError',message:'Extension scan cancelled.'});
});
