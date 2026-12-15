'use strict';
// Two clean-ups for an address the user opens: drop tracking parameters and
// prefer HTTPS. Both are pure functions. The shield applies them to pages.

// Click and campaign IDs that only serve the tracker. Removing one never
// changes which page loads.
const PARAMS = new Set(['fbclid', 'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'msclkid', 'yclid',
  'ysclid', 'twclid', 'ttclid', 'li_fat_id', 'igshid', 'igsh', 'mc_cid', 'mc_eid', '_hsenc', '_hsmi',
  '__hssc', '__hstc', '__hsfp', 'hsctatracking', 'mkt_tok', 'vero_id', 'vero_conv', 'oly_anon_id',
  'oly_enc_id', '_openstat', 'srsltid', 's_kwcid', 'ef_id', 'epik', 'rdt_cid', 'sccid', 'irclickid',
  'wickedid', '_gl', 'pk_campaign', 'pk_kwd', 'pk_source', 'pk_medium']);
const PREFIXES = ['utm_', 'mtm_'];
// Share IDs that mean something else on other sites.
const SITE_PARAMS = [
  [['youtube.com', 'youtu.be', 'spotify.com'], ['si']],
  [['x.com', 'twitter.com'], ['ref_src', 'ref_url']],
];
const under = (host, domain) => host === domain || host.endsWith('.' + domain);

function tracking(name, host) {
  const key = name.toLowerCase();
  return PARAMS.has(key) || PREFIXES.some(prefix => key.startsWith(prefix)) ||
    SITE_PARAMS.some(([sites, names]) => names.includes(key) && sites.some(site => under(host, site)));
}

// The address without tracking parameters, or null when it has none. Works
// on the raw query so the other parameters keep their exact spelling.
function stripTracking(url) {
  if (!url.search || url.search.length > 8192) return null;
  const parts = url.search.slice(1).split('&');
  const kept = parts.filter(part => {
    let name = part.split('=', 1)[0];
    try { name = decodeURIComponent(name.replace(/\+/g, ' ')); } catch { return true; }
    return !name || !tracking(name, url.hostname);
  });
  if (kept.length === parts.length) return null;
  const clean = new URL(url.href);
  clean.search = kept.join('&');
  return clean.href;
}

// Routers, printers and development servers have no certificate.
function localHost(host) {
  const name = host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!name.includes('.') && !name.includes(':')) return true;
  if (/\.(localhost|local|lan|internal|home\.arpa|test)$/.test(name)) return true;
  if (/^(127|10)\.\d+\.\d+\.\d+$|^192\.168\.\d+\.\d+$|^169\.254\.\d+\.\d+$/.test(name)) return true;
  const b = /^172\.(\d+)\.\d+\.\d+$/.exec(name);
  if (b && +b[1] >= 16 && +b[1] <= 31) return true;
  return name === '::1' || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe[89ab][0-9a-f]:/.test(name);
}

// The https:// form of a public http:// address, or null.
function upgrade(url) {
  if (url.protocol !== 'http:' || localHost(url.hostname) || (url.port && url.port !== '80')) return null;
  const secure = new URL(url.href);
  secure.protocol = 'https:';
  secure.port = '';
  return secure.href;
}

module.exports = {stripTracking, upgrade, localHost};
