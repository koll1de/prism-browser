'use strict';

// Cookie names are case-sensitive. Keep the variable parts narrow so names
// like _gateway, _ga_session and __utm_preferences stay with their sites.
const analytics = new Set([
  '_ga', '_gid', '_gat', '_gcl_au', '_gcl_aw', '_gcl_dc',
  '__utma', '__utmb', '__utmc', '__utmt', '__utmv', '__utmz', '__utmx', '__utmxx',
  '_fbp', '_fbc', '_ttp', '_tt_enable_cookie',
]);
function isAnalytics(name) {
  return analytics.has(name) || /^_ga_[A-Z0-9]{3,24}$/.test(name) ||
    /^_gat_gtag_UA_\d+_\d+$/.test(name);
}
function analyticsPair(pair) {
  const i = pair.indexOf('=');
  return i > 0 && isAnalytics(pair.slice(0, i).trim());
}

const removeResponse = new Set([
  'nel', 'report-to', 'reporting-endpoints', 'speculation-rules', 'x-dns-prefetch-control',
]);

// Only the web partition is passed here. Keep this independent of Shield's
// onBeforeRequest listener and install both hooks before any async cleanup.
function installPrivacyHeaders(session) {
  session.webRequest.onBeforeSendHeaders(({ requestHeaders }, done) => {
    const headers = { ...requestHeaders };
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'sec-gpc') delete headers[key];
      if (lower !== 'cookie') continue;
      const pairs = headers[key].split(';');
      const kept = pairs.filter(pair => !analyticsPair(pair));
      if (kept.length === pairs.length) continue;
      if (!kept.some(pair => pair.trim())) delete headers[key];
      else headers[key] = kept.join(';').trimStart();
    }
    headers['Sec-GPC'] = '1';
    done({ requestHeaders: headers });
  });
  session.webRequest.onHeadersReceived(({ responseHeaders }, done) => {
    if (!responseHeaders) return done({});
    const headers = { ...responseHeaders };
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (removeResponse.has(lower)) delete headers[key];
      if (lower !== 'set-cookie') continue;
      // Each Set-Cookie is a separate line. Expires dates can contain commas.
      const kept = headers[key].filter(line => !analyticsPair(line));
      if (kept.length) headers[key] = kept;
      else delete headers[key];
    }
    headers['X-DNS-Prefetch-Control'] = ['off'];
    done({ responseHeaders: headers });
  });
  session.cookies?.on?.('changed', (_event, cookie, _cause, removed) => {
    if (!removed && isAnalytics(cookie.name)) removeAnalytics(session.cookies, cookie);
  });
  return clearAnalytics(session.cookies);
}

async function removeAnalytics(cookies, {name, domain, path}) {
  if (!domain) return;
  try {
    // This URL scopes a local cookie operation. No request goes to the site.
    const scope = new URL('https://' + domain.replace(/^\./, ''));
    scope.pathname = path || '/';
    await cookies.remove(scope.href, name);
  } catch { /* Continue filtering headers even if a stored cookie is locked. */ }
}

async function clearAnalytics(cookies) {
  if (!cookies) return;
  let entries;
  try { entries = await cookies.get({}); } catch { return; }
  for (const cookie of entries) if (isAnalytics(cookie.name)) await removeAnalytics(cookies, cookie);
}

module.exports = { installPrivacyHeaders };
