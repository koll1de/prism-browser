'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {spawn} = require('node:child_process');

// Only offline builds ship a manifest alongside the trusted shell. It pins the
// helper and portable runtime from the verified release, never the download
// directory or the updatable, vendor-signed definition databases.
function matches(file, hash) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.size > 0 && stat.size < 96*1024*1024 &&
    createHash('sha256').update(fs.readFileSync(file)).digest('hex') === hash;
}

function trusted(root, files) {
  try {
    if (!fs.lstatSync(root).isDirectory() || !fs.lstatSync(path.join(root,'certs')).isDirectory()) return false;
    for (const name of ['clamscan.exe','freshclam.exe','freshclam.conf','certs/clamav.crt','libclamav.dll']) {
      if (!Object.hasOwn(files, name)) return false;
    }
    // Fail on extra libraries as well as replaced or missing files.
    if (fs.readdirSync(root).some(n => /\.(dll|exe)$/i.test(n) && !Object.hasOwn(files,n))) return false;
    return Object.entries(files).every(([name, hash]) =>
      /^(?:[a-zA-Z0-9._-]+\.dll|clamscan\.exe|freshclam\.exe|freshclam\.conf|certs\/clamav\.crt)$/.test(name) &&
      matches(path.join(root,name),hash));
  } catch { return false; }
}

function databaseDate(root) {
  for (const name of ['daily.cvd','daily.cld']) {
    let fd;
    try {
      fd = fs.openSync(path.join(root,'db',name), 'r');
      const bytes = Buffer.alloc(512);
      if (fs.readSync(fd,bytes,0,bytes.length,0) !== bytes.length) continue;
      const fields = bytes.toString('ascii').split(':');
      const time = Number(fields[8]?.replace(/[ \0]+$/, '')) * 1000;
      if (fields[0] === 'ClamAV-VDB' && time > 0 && time <= Date.now()) return time;
    } catch { /* Missing database. Manual refresh is still available. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return 0;
}

function localScanner(directory, manifest = path.join(__dirname,'offline-av.json'), launch = spawn) {
  if (!fs.existsSync(manifest)) return null;
  const {helper,files} = JSON.parse(fs.readFileSync(manifest,'utf8'));
  if (!matches(path.join(directory,'prism-core.exe'),helper)) throw Error('Unexpected download helper');
  const root = path.join(path.dirname(directory),'offline-av');
  const verified = trusted(root,files);
  let running;
  const status = (result = '') => ({evt:'scanner', verified, time:databaseDate(root), result});
  function update(emit) {
    if (running) return;
    if (!verified || !trusted(root,files)) return emit({...status('failed'), verified:false});
    // No arguments, destination, proxies, or hooks come from the web view.
    try {
      const child = launch(path.join(root,'freshclam.exe'), ['--config-file=' + path.join(root,'freshclam.conf')], {
        cwd:root, windowsHide:true, stdio:'ignore', timeout:300000,
      });
      running = child;
      function finish(ok) {
        if (running !== child) return;
        running = null;
        emit(status(ok ? 'updated' : 'failed'));
      }
      child.once('error', () => finish(false));
      child.once('exit', code => finish(code === 0));
    } catch { emit(status('failed')); }
  }
  return {verified, status, update, stop() { if (running) running.kill(); }};
}

module.exports = {localScanner};
