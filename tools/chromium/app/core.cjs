'use strict';
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const {localScanner} = require('./offline-av.cjs');

// Anonymous pipes to the packaged Rust binary. No localhost server, command
// line from a website, or general-purpose request channel in a web renderer.
function startCore(directory, onEvent, onFailure) {
  const scanner = localScanner(directory);
  const env = {...process.env};
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'PRISM_OFFLINE_AV_VERIFIED') delete env[key];
  }
  if (scanner?.verified) env.PRISM_OFFLINE_AV_VERIFIED = '1';
  const child = spawn(path.join(directory, 'prism-core.exe'), [], {
    cwd:directory, windowsHide:true, stdio:['pipe','pipe','ignore'], env,
  });
  let closing = false, failed = false;
  function fail() {
    if (closing || failed) return;
    failed = true;
    onFailure();
  }
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('exit', fail);
  const responses = readline.createInterface({input:child.stdout, crlfDelay:Infinity});
  responses.on('error', fail);
  responses.on('line', line => {
    if (closing || failed) return;
    try {
      if (Buffer.byteLength(line) > 256 * 1024) return fail();
      onEvent(JSON.parse(line));
    } catch { fail(); }
  });
  function send(message) {
    if (closing || failed || !child.stdin.writable) return false;
    const frame = JSON.stringify(message) + '\n';
    if (Buffer.byteLength(frame) > 256 * 1024) return false;
    if (child.stdin.writableLength > 16 * 1024 * 1024) {
      // Avoid unbounded queues if the helper is unresponsive.
      queueMicrotask(fail);
      return false;
    }
    child.stdin.write(frame);
    return true;
  }
  return {
    send, scanner,
    close() {
      if (closing) return;
      closing = true;
      scanner?.stop();
      child.stdin.end(); // EOF cancels outstanding jobs and releases staging folders.
      const timeout = setTimeout(() => { if (child.exitCode === null) child.kill(); }, 5000);
      timeout.unref();
      child.once('exit', () => clearTimeout(timeout));
    },
  };
}

module.exports = { startCore };
