'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {SHELL} = require('./policy.cjs');

// The only two resources available to the trusted session are its own
// packaged HTML and the current Rust-produced local WebM, if requested.
function shellResources({session, net, directory}) {
  let current = null;
  session.protocol.handle('prism-ui', async request => {
    if (request.method !== 'GET') return new Response(null, {status:405});
    if (request.url === SHELL) {
      const body = await fs.promises.readFile(path.join(directory, 'shell.html'));
      return new Response(body, {
        headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',
          'X-Content-Type-Options':'nosniff','Content-Security-Policy':"frame-ancestors 'none'"},
      });
    }
    if (!current || request.url !== current.url) return new Response(null, {status:404});
    const range = request.headers.get('range');
    try {
      return await net.fetch(current.file, {headers: range ? {Range:range} : {}});
    } catch { return new Response(null, {status:404}); }
  });
  return {
    reset() { current = null; },
    preview(message) {
      current = null;
      const {url:file, ...event} = message;
      if (typeof file !== 'string' ||
          !/^file:\/\/\/[A-Za-z]:\/[^?#\\]+\/\.prism-[0-9a-f]{16}\/video\.webm$/.test(file)) return event;
      const url = 'prism-ui://shell/preview/' + randomBytes(16).toString('hex') + '.webm';
      current = {file,url};
      return {...event,url};
    },
  };
}

module.exports = { shellResources };
