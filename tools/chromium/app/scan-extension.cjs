'use strict';
const child = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const {localScanner} = require('./offline-av.cjs');

const MiB = 1024 * 1024;
const MAX_AGE = 14 * 86400000;
const UNAVAILABLE = 'A verified offline ClamAV installation is required to add extensions.';
const OUTDATED = 'Update the local ClamAV definitions before adding extensions.';
const INCOMPLETE = 'ClamAV could not verify every extension file. Installation stopped.';
class ScanError extends Error {}

async function plainDirectory(directory) {
  if (!path.isAbsolute(directory) || /^[\\/]{2}|[\r\n]|\.asar(?:[\\/]|$)/i.test(directory) ||
      path.normalize(directory) !== directory || !(await fs.lstat(directory)).isDirectory() ||
      path.relative(directory, await fs.realpath(directory)) !== '') throw new ScanError(INCOMPLETE);
}

function current(scanner) {
  if (scanner?.verified !== true) throw new ScanError(UNAVAILABLE);
  const {verified, time} = scanner.status();
  if (verified !== true) throw new ScanError(UNAVAILABLE);
  const age = Date.now() - time;
  if (!Number.isSafeInteger(time) || time <= 0 || age < 0 || age > MAX_AGE) throw new ScanError(OUTDATED);
}

async function checkScanner(directory, root, db) {
  await plainDirectory(directory);
  await plainDirectory(root);
  await plainDirectory(db);
  const entries = await fs.readdir(db, {withFileTypes:true});
  if (entries.some(file => !file.isFile())) throw new ScanError(OUTDATED);
  for (const name of ['main', 'daily', 'bytecode']) {
    const matches = entries.filter(file => file.name === name+'.cvd' || file.name === name+'.cld');
    if (matches.length !== 1 || !(await fs.stat(path.join(db,matches[0].name))).size)
      throw new ScanError(OUTDATED);
  }
  // The startup verdict could predate a changed executable or DLL.
  current(localScanner(directory, path.join(directory,'resources','app','offline-av.json')));
}

// Require the same complete, ordinary files before and after the child runs.
// ClamAV can return code zero after skipping a file, so account for each line.
async function inventory(folder, signal) {
  await plainDirectory(folder);
  const records = new Map();
  let bytes = 0, paths = 0;
  async function visit(directory, depth) {
    if (depth > 32) throw new ScanError(INCOMPLETE);
    for (const name of await fs.readdir(directory)) {
      signal?.throwIfAborted();
      if (++paths > 12000 || /[\x00-\x1f\\/:]|\uFFFD|\.asar$/i.test(name)) throw new ScanError(INCOMPLETE);
      const file = path.join(directory,name);
      const stat = await fs.lstat(file);
      if (stat.isDirectory()) {
        await visit(file, depth+1);
        continue;
      }
      bytes += stat.size;
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64*MiB || bytes > 161*MiB || records.size >= 8192)
        throw new ScanError(INCOMPLETE);
      const contents = await fs.readFile(file,{signal});
      if (contents.length !== stat.size) throw new ScanError(INCOMPLETE);
      const line = file + (stat.size ? ': OK' : ': Empty file');
      records.set(line, createHash('sha256').update(contents).digest('hex'));
    }
  }
  await visit(folder,0);
  if (!records.size) throw new ScanError(INCOMPLETE);
  return records;
}

function scan(root, db, folder, signal) {
  // No shell, updater, daemon, network fallback, or caller-supplied flags.
  const env = {};
  for (const key of ['SystemRoot','WINDIR','TEMP','TMP','USERPROFILE','LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const args = [
    '--stdout','--no-summary','--database='+db,'--cvdcertsdir='+path.join(root,'certs'),
    '--official-db-only=yes','--fail-if-cvd-older-than=14','--recursive=yes',
    '--alert-exceeds-max=yes','--alert-encrypted=yes','--max-filesize=128M',
    '--max-scansize=512M','--max-dir-recursion=48','--max-scantime=300000',
    '--follow-dir-symlinks=0','--follow-file-symlinks=0',folder
  ];
  // Stop before ClamAV's own time limit, which could otherwise return clean.
  const options = {cwd:root, shell:false, windowsHide:true, signal, env,
    timeout:180000, maxBuffer:24*MiB, encoding:'utf8'};
  return new Promise((resolve,reject) => {
    child.execFile(path.join(root,'clamscan.exe'),args,options,(error,stdout,stderr) => {
      if (error?.code === 1) return reject(new ScanError('ClamAV blocked this extension. Installation stopped.'));
      if (error || stderr) return reject(new ScanError(INCOMPLETE));
      resolve(stdout);
    });
  });
}

async function scanExtension(directory, scanner, folder, signal) {
  try {
    signal?.throwIfAborted();
    current(scanner);
    const root = path.join(path.dirname(directory),'offline-av'), db = path.join(root,'db');
    const before = await inventory(folder,signal);
    await checkScanner(directory,root,db);
    signal?.throwIfAborted();
    const output = await scan(root,db,folder,signal);
    const pending = new Set(before.keys());
    for (const line of output.replace(/\r?\n$/,'').split(/\r?\n/)) {
      if (!pending.delete(line)) throw new ScanError(INCOMPLETE);
    }
    if (pending.size) throw new ScanError(INCOMPLETE);
    const after = await inventory(folder,signal);
    if (before.size !== after.size) throw new ScanError(INCOMPLETE);
    for (const [file,digest] of before) {
      if (after.get(file) !== digest) throw new ScanError(INCOMPLETE);
    }
    signal?.throwIfAborted();
    return before.size;
  } catch (error) {
    // Filesystem and child process exceptions can contain private paths.
    if (signal?.aborted) throw Object.assign(new Error('Extension scan cancelled.'), {name:'AbortError'});
    if (error instanceof ScanError) throw error;
    throw new ScanError(INCOMPLETE);
  }
}

module.exports = {scanExtension};
