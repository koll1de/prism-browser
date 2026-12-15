'use strict';
// Runs in every site before the site's own scripts.
//
// Sign-in pages (Instagram, GitHub, Amazon, Google) ask on load for a passkey
// to offer in the autofill list. Electron has no such list, so Windows opened
// its passkey dialog over the browser on every visit. Tell pages the list is
// unavailable. A "Sign in with a passkey" button still opens the dialog.
const {contextBridge, webFrame} = require('electron');

function quietPasskeys() {
  const key = globalThis.PublicKeyCredential;
  const proto = globalThis.CredentialsContainer?.prototype;
  if (!key || !proto?.get) return;
  key.isConditionalMediationAvailable = () => Promise.resolve(false);
  const get = proto.get;
  proto.get = function (options) {
    if (options?.mediation !== 'conditional') return get.call(this, options);
    // Like a list the user never picks from: pending until the page aborts.
    return new Promise((_resolve, reject) => {
      const signal = options.signal;
      const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, {once:true});
    });
  };
}

try {
  if (contextBridge.executeInMainWorld) contextBridge.executeInMainWorld({func:quietPasskeys});
  else webFrame.executeJavaScript('(' + quietPasskeys + ')()');
} catch { /* The page keeps Chromium's default behaviour. */ }
