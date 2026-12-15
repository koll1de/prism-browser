'use strict';

const { MAX_CRX_BYTES } = require('./crx.cjs');
const ID = /^[a-p]{32}$/;
const UPDATE = 'https://clients2.google.com/service/update2/crx';
const REDIRECT = new Set([301, 302, 303, 307, 308]);

// Only the ID may cross from a pasted link into a download request.
function storeId(input) {
  if (typeof input !== 'string' || input.length > 8192) return null;
  if (ID.test(input)) return input;
  if (/[\x00-\x20\x7f\\]/.test(input) ||
      !/^https:\/\/chromewebstore\.google\.com(?::443)?\/detail\//i.test(input)) return null;
  const url = URL.parse(input);
  if (!url || url.origin !== 'https://chromewebstore.google.com' || url.username || url.password) return null;
  const match = /^\/detail\/(?:([^/]+)\/)?([a-p]{32})\/?$/.exec(url.pathname);
  if (!match) return null;
  // Reject segments that URL normalization would silently remove or split.
  try {
    const rawPath = input.slice(input.indexOf('/', 'https://'.length)).split(/[?#]/, 1)[0];
    if (decodeURIComponent(rawPath) !== decodeURIComponent(url.pathname) ||
        (match[1] && /[/\\\x00-\x1f\x7f]/.test(decodeURIComponent(match[1])))) return null;
  } catch { return null; }
  return match[2];
}

function updateURL(id, version) {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Invalid Chrome Web Store ID.');
  if (typeof version !== 'string' || !/^\d{1,6}(?:\.\d{1,6}){3}$/.test(version))
    throw new Error('Missing or invalid Chromium version.');
  const os = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform];
  const arch = { ia32: 'x86', x64: 'x64', arm64: 'arm64', arm: 'arm' }[process.arch];
  if (!os || !arch) throw new Error('Unsupported Chrome Web Store platform.');
  const url = new URL(UPDATE);
  url.search = new URLSearchParams({
    response: 'redirect', prod: 'chromiumcrx', prodversion: version, os, arch,
    acceptformat: 'crx3', x: 'id=' + id + '&installsource=ondemand&uc'
  });
  return url;
}

function nextURL(location, previous) {
  if (!location || /[\x00-\x20\x7f\\#]/.test(location) || /^([a-z]+:)?\/\/[^/]*@/i.test(location)) return null;
  const url = URL.parse(location, previous);
  if (!url || url.username || url.password || url.protocol !== 'https:' || url.port) return null;
  if (url.origin === 'https://clients2.googleusercontent.com' &&
      /^\/crx\/(?:blobs|download)(?:\/|$)/.test(url.pathname)) return url;
  if (url.origin === 'https://chrome.google.com' && url.pathname.startsWith('/webstore/download/')) return url;
  if (url.origin + url.pathname === UPDATE) return url;
  return null;
}

async function readCrx(response, signal) {
  if (response.status !== 200 || !response.body || response.headers.has('content-range'))
    throw new Error('The Chrome Web Store did not return a complete extension.');
  const encoding = response.headers.get('content-encoding');
  if (encoding && encoding.toLowerCase() !== 'identity') throw new Error('Unexpected extension encoding.');
  const length = response.headers.get('content-length');
  const tooLarge = 'The extension exceeds the 64 MiB download limit.';
  if (length !== null && !/^\d+$/.test(length)) throw new Error('Invalid extension size.');
  if (Number(length) > MAX_CRX_BYTES) throw new Error(tooLarge);

  // Bound memory even when the server sends tiny chunks or omits Content-Length.
  let bytes = Buffer.alloc(0), size = 0;
  for await (const chunk of response.body) {
    signal.throwIfAborted();
    const next = size + chunk.byteLength;
    if (next > MAX_CRX_BYTES) throw new Error(tooLarge);
    if (length !== null && next > Number(length)) throw new Error('Incorrect extension size.');
    if (next > bytes.length) {
      const capacity = Math.min(MAX_CRX_BYTES, Math.max(next, Number(length), bytes.length * 2, 8192));
      const grown = Buffer.alloc(capacity);
      bytes.copy(grown, 0, 0, size);
      bytes = grown;
    }
    bytes.set(chunk, size);
    size = next;
  }
  signal.throwIfAborted();
  if (length !== null && size !== Number(length)) throw new Error('Incomplete extension download.');
  // The caller must still verify both CRX3 signatures and the requested ID.
  if (size < 12 || bytes.toString('latin1', 0, 4) !== 'Cr24' || bytes.readUInt32LE(4) !== 3)
    throw new Error('The Chrome Web Store did not return a CRX3 extension.');
  return bytes.subarray(0, size);
}

async function fetchCrx(id, { fetch, signal = AbortSignal.timeout(60000), version }) {
  let url = updateURL(id, version);
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted();
    const response = await fetch(url.href, {
      method: 'GET', signal, redirect: 'manual', credentials: 'omit', cache: 'no-store',
      referrer: '', referrerPolicy: 'no-referrer', headers: { 'Accept-Encoding': 'identity' }
    });
    try {
      signal.throwIfAborted();
      if (response.redirected) throw new Error('Unexpected automatic Chrome Web Store redirect.');
      if (!REDIRECT.has(response.status)) return await readCrx(response, signal);
      const next = nextURL(response.headers.get('location'), url);
      if (!next || redirects >= 3) throw new Error('Blocked a Chrome Web Store redirect.');
      url = next;
    } finally {
      if (response.body && !response.bodyUsed) await response.body.cancel().catch(() => {});
    }
  }
}

module.exports = { storeId, fetchCrx };
