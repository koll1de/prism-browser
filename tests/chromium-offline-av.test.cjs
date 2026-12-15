'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {EventEmitter} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {localScanner} = require('../tools/chromium/app/offline-av.cjs');
const {command} = require('../tools/chromium/app/policy.cjs');

function fixture(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'prism-av-test-'));
  const av = path.join(tmp,'offline-av'), dir = path.join(tmp,'current');
  const config = path.join(dir,'offline-av.json');
  for (const folder of [dir,path.join(av,'certs'),path.join(av,'db')]) fs.mkdirSync(folder,{recursive:true});
  const written = [];
  function write(file, value) {
    fs.writeFileSync(file, value);
    written.push(file);
    return createHash('sha256').update(value).digest('hex');
  }
  const helper = write(path.join(dir,'prism-core.exe'),'helper');
  const files = {};
  for (const name of ['clamscan.exe','freshclam.exe','freshclam.conf','libclamav.dll','certs/clamav.crt']) {
    files[name] = write(path.join(av,name),name);
  }
  write(config,JSON.stringify({helper, files}));
  write(path.join(av,'db','daily.cvd'),'ClamAV-VDB:date:v:s:f:m:s:b:1700000000'.padEnd(512));
  t.after(() => {
    for (const name of written) fs.unlinkSync(name);
    for (const folder of ['certs','db']) fs.rmdirSync(path.join(av,folder));
    for (const folder of [av,dir,tmp]) fs.rmdirSync(folder);
  });
  const child = new EventEmitter(), calls = [];
  const create = () => localScanner(dir,config,(...args) => {calls.push(args);return child;});
  return {create,dir,av,calls,child,write};
}

test('only an explicit refresh starts one fixed updater and reports the result', t => {
  const {create,child,av,calls} = fixture(t);
  const scanner = create(), events = [];
  assert.ok(scanner.verified);
  assert.equal(scanner.status().time,1700000000000);
  assert.equal(calls.length,0);
  assert.deepEqual(command({cmd:'refresh_av',url:'https://example.org/',args:['ignored']}),{cmd:'refresh_av'});
  assert.equal(command({cmd:'refresh_av'},'http://127.0.0.1:1234/prism-benchmark'),null);
  for (let i=0;i<2;i++) scanner.update(e=>events.push(e));
  assert.equal(calls.length,1);
  assert.equal(calls[0][0],path.join(av,'freshclam.exe'));
  assert.deepEqual(calls[0][1],['--config-file='+path.join(av,'freshclam.conf')]);
  child.emit('exit',0);
  assert.equal(events[0].result,'updated');
  scanner.update(e=>events.push(e));
  child.emit('error',new Error('unavailable'));
  assert.equal(events[1].result,'failed');
});

test('unverified or changed components cannot invoke the updater', t => {
  const {create,dir,av,calls,write} = fixture(t);
  const scanner = create();
  write(path.join(av,'extra.dll'),'unexpected');
  assert.equal(create().verified,false);
  fs.writeFileSync(path.join(av,'freshclam.conf'),'unexpected');
  scanner.update(msg=>assert.equal(msg.verified,false));
  assert.equal(calls.length,0);
  fs.writeFileSync(path.join(dir,'prism-core.exe'),'changed');
  assert.throws(create,/Unexpected download helper/);
});
