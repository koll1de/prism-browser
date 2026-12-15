'use strict';
// Installed only on the packaged shell. Web tabs have no preload and live
// in another session. Never export the IPC object or pass events through.
const { contextBridge, ipcRenderer } = require('electron');
if (process.isMainFrame && location.href === 'prism-ui://shell/index.html?native=1') {
  let subscribed = false;
  contextBridge.exposeInMainWorld('prismHost', {
    send(message) { ipcRenderer.send('prism:ui', message); },
    listen(callback) {
      if (subscribed || typeof callback !== 'function') return;
      subscribed = true;
      ipcRenderer.on('prism:event', (_, data) => callback(data));
    },
  });
}
