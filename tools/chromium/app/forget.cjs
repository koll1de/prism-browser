'use strict';
// "Forget this site": delete what one site keeps in the browser. Cookies
// and stored data go, which also signs the user out there.

const STORAGES = ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem', 'websql'];
const tidy = name => String(name || '').toLowerCase().replace(/^\./, '').replace(/\.$/, '');
const under = (host, domain) => host === domain || host.endsWith('.' + domain);

// The widest domain this site set a cookie for, such as example.com for
// www.example.com. Chromium refuses cookies for whole suffixes like co.uk,
// so this never reaches another company's sites.
function siteRoot(host, cookies) {
  let root = host.replace(/^www\./, '');
  for (const cookie of cookies) {
    const domain = tidy(cookie.domain);
    if (domain && domain.includes('.') && under(host, domain) && domain.length < root.length) root = domain;
  }
  return root;
}

async function forgetSite(session, address) {
  const url = URL.parse(address || '');
  if (!url || !['http:', 'https:'].includes(url.protocol)) return 0;
  const host = tidy(url.hostname);
  const cookies = await session.cookies.get({});
  const root = siteRoot(host, cookies);
  const origins = new Set([url.origin, 'https://' + root, 'https://www.' + root]);
  let removed = 0;
  for (const cookie of cookies) {
    const domain = tidy(cookie.domain);
    if (!under(domain, root)) continue;
    origins.add('https://' + domain);
    const from = (cookie.secure ? 'https://' : 'http://') + domain + (cookie.path || '/');
    try { await session.cookies.remove(from, cookie.name); removed++; } catch { /* Already gone. */ }
  }
  for (const origin of origins) {
    try { await session.clearStorageData({origin, storages:STORAGES}); } catch { /* Nothing stored. */ }
  }
  return removed;
}

module.exports = {forgetSite, siteRoot};
