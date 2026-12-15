'use strict';

const { win32 } = require('node:path');
const { createHash } = require('node:crypto');
const { webURL } = require('./policy.cjs');

const movieExtension = /\.(mp4|m4v|webm|mov|ogv|ogg|mkv|avi|mpeg|mpg|3gp|ts)$/i;
const formats = new Map([
  ['video/mp4', ['mp4','m4v']], ['application/mp4', ['mp4','m4v']], ['video/x-m4v', ['m4v','mp4']],
  ['video/webm', ['webm']], ['video/quicktime', ['mov']], ['video/x-matroska', ['mkv']],
  ['video/ogg', ['ogv','ogg']], ['application/ogg', ['ogv','ogg']], ['video/mpeg', ['mpeg','mpg']],
  ['video/x-msvideo', ['avi']], ['video/avi', ['avi']], ['video/3gpp', ['3gp']], ['video/mp2t', ['ts']],
]);
function movieType(url) {
  return movieExtension.exec(new URL(url).pathname)?.[1].toLowerCase();
}

function videoDestination(file, isFrame, allowStem = false) {
  if (typeof file !== 'string' || !/^[a-z]:\\/i.test(file) ||
      win32.normalize(file) !== file || /[<>:"/|?*\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(file.slice(2))) return null;
  const name = win32.basename(file);
  const stem = allowStem && !isFrame && !!name && !name.includes('.') && name.trim() === name;
  if ((!stem && !(isFrame ? /\.png$/i : movieExtension).test(name)) || name.startsWith('.') ||
      /^(?:con|nul|prn|aux|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) return null;
  return {name, directory:win32.dirname(file)};
}

// A direct save copies the response as-is. Never label WebM bytes as MP4.
// On an extensionless URL the dialog asks for a stem and the response
// supplies the extension. An explicit, conflicting suffix is rejected.
function originalName(entry, item) {
  const mime = item.getMimeType().split(';')[0].trim().toLowerCase();
  if (!entry.url) return mime === 'image/png' ? entry.name : null;
  const final = webURL(item.getURL());
  if (!final) return null;
  let allowed = formats.get(mime);
  if (mime === 'application/octet-stream') {
    const type = movieType(final) || movieType(entry.url);
    if (type) allowed = [type];
  }
  if (!allowed) return null;
  const ext = movieExtension.exec(entry.name)?.[1].toLowerCase();
  if (ext) return allowed.includes(ext) ? entry.name : null;
  return entry.name + '.' + allowed[0];
}

// Electron can set the destination only inside will-download. Rust reserves
// fresh staging paths ahead of time, then scans and publishes by ID alone.
function validStage(path) {
  return typeof path === 'string' &&
    /^[a-z]:\\(?:[^<>:"/\\|?*\x00-\x1f]+\\)*\.prism-[a-f0-9]{16}\\incoming\.prism-part$/i.test(path) &&
    win32.normalize(path) === path;
}

function installDownloads({ session, send, emit, online, getSource, benchmark, shell, extraSessions = [] }) {
  const slots = new Map(); // null until the matching reserved event
  const active = new Map();
  const starts = [];
  let next = 1, closed = false, enabled = !!online();
  // A folder picked for this session. Ordinary downloads go there instead of
  // Downloads until Prism closes or the user switches back.
  let folder = null;
  const accepting = () => !closed && !benchmark && enabled && online();
  const finish = (id, ok) => send({ cmd: 'download_done', id, ok });
  let choice;
  // Electron's will-download may arrive *after* a failed or timed-out
  // dispatch. Discard these responses instead of assigning an ordinary
  // Downloads slot. Keep no signed addresses or paths after expiration.
  const expired = new WeakMap(), expiredFrames = new WeakSet();
  const key = url => createHash('sha256').update(url).digest('hex');
  const firstURL = item => item.getURLChain?.()?.[0] || item.getURL();
  const frameImage = item => item.getURL().startsWith('blob:') &&
    /^videoframe_\d+\.png$/i.test(item.getFilename());
  function rememberExpired(entry) {
    if (!entry.url) return expiredFrames.add(entry.frame);
    if (!expired.has(entry.contents)) expired.set(entry.contents,new Set());
    expired.get(entry.contents).add(key(entry.url));
  }
  function live(entry) {
    if (!accepting() || !entry.current() || entry.contents.isDestroyed?.()) return false;
    if (!entry.owner) return true; // trusted local preview
    const owner = getSource(entry.contents.id);
    return !owner || (owner.tab === entry.owner.tab && owner.generation === entry.owner.generation);
  }
  // Only a native menu command can supply a Save As destination. Bind one
  // Rust reservation to the originating view and the precise file or frame.
  function settle(entry, accepted, reason) {
    if (!entry || choice !== entry) return;
    choice = null;
    clearTimeout(entry.timer);
    if (!accepted) {
      if (entry.dispatched && !entry.received) rememberExpired(entry);
      finish(entry.id, false);
      if (reason) entry.onError?.(reason);
    }
    entry.resolve(accepted);
  }
  function saveAs({contents, frame, file, url, current, start, prepare, onError}) {
    if (!accepting() || !contents || !frame || choice || !current() || active.size >= 2 || next >= 0x80000000 ||
        (url && (contents === shell || webURL(url) !== url))) return Promise.resolve(false);
    const target = videoDestination(file, !url, !!url && !movieType(url));
    const owner = contents === shell ? null : getSource(contents.id);
    if (!target || (!owner && contents !== shell)) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = next++;
      const entry = choice = {id, contents, frame, ...target, url, current, start, prepare, owner, onError, resolve};
      entry.timer = setTimeout(() => settle(entry, false, 'The video save timed out. Please try again.'), 15000);
      entry.timer.unref();
      if (!send({cmd:'reserve_video', id, directory:entry.directory})) settle(entry, false);
    });
  }
  function matches(entry, item, contents, frame) {
    if (!entry?.dispatched || contents !== entry.contents) return false;
    if (entry.url) {
      return firstURL(item) === entry.url && (!frame || frame === contents.mainFrame);
    }
    return frame === entry.frame && frameImage(item);
  }

  function refill() {
    // Limit both concurrent transfers and preallocated temporary directories.
    while (accepting() && slots.size + active.size < 2 && next < 0x80000000) {
      const id = next++;
      slots.set(id, null);
      const sent = folder ? send({ cmd: 'reserve_video', id, directory: folder }) : send({ cmd: 'reserve', id });
      if (!sent) {
        slots.delete(id);
        break;
      }
    }
  }

  function reserved({ id, path }) {
    const entry = choice;
    if (entry && entry.id === id) {
      if (entry.path) return;
      if (!validStage(path) || win32.dirname(win32.dirname(path)) !== entry.directory ||
          !live(entry)) return settle(entry, false);
      entry.path = path;
      async function dispatch() {
        if (entry.prepare && !await entry.prepare()) return settle(entry, false);
        if (choice !== entry || !live(entry)) return settle(entry, false);
        entry.dispatched = true;
        if (!await entry.start()) settle(entry, false);
      }
      dispatch().catch(() => settle(entry, false));
      return;
    }
    if (slots.get(id) !== null) return;
    if (validStage(path) && accepting() && (!folder || win32.dirname(win32.dirname(path)) === folder)) {
      slots.set(id, path);
    } else {
      slots.delete(id);
      // Do not immediately retry a failed reservation (e.g. disk full).
      if (path) finish(id, false);
    }
  }

  function begin(event, item, contents, frame) {
    let id, picked;
    try {
      if (!accepting() || !contents) return event.preventDefault();
      if (matches(choice,item,contents,frame)) {
        picked = choice;
        picked.received = true;
      } else if (expired.get(contents)?.has(key(firstURL(item))) ||
                 (expiredFrames.has(frame) && frameImage(item))) {
        return event.preventDefault();
      }
      const now = performance.now();
      while (starts.length && starts[0] <= now - 10000) starts.shift();
      // A stale menu or an HTML error page must not fall through to an
      // ordinary download when the user selected a video filename.
      if (active.size >= 2 || starts.length >= 8 ||
          (picked ? !live(picked) : contents === shell || !getSource(contents.id)) ||
          (!picked && frame && frame !== contents.mainFrame) ||
          !['https:', 'http:', 'blob:', 'data:'].includes(new URL(item.getURL()).protocol)) {
        settle(picked, false);
        return event.preventDefault();
      }
      const suggested = picked ? originalName(picked,item) : item.getFilename();
      if (picked && !suggested) {
        settle(picked, false, 'Could not verify the video format or match the filename. Nothing was saved.');
        return event.preventDefault();
      }
      const slot = picked ? [picked.id, picked.path] : [...slots].find(([, path]) => path);
      if (!slot) {
        event.preventDefault();
        refill();
        return;
      }
      const path = slot[1];
      id = slot[0];
      slots.delete(id);
      starts.push(now);
      // The website supplies display text only. Rust also sanitizes the
      // published filename, including Windows device names and extensions.
      const name = suggested && suggested.length <= 1024
        ? suggested.toWellFormed().replace(/[<>:"/\\|?*\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '_')
        : 'download';
      item.setSavePath(path);
      if (item.getSavePath() !== path || !send({ cmd: 'download_start', id, name })) {
        throw new Error('Cannot stage download');
      }

      function done(ok) {
        if (!active.delete(id)) return;
        finish(id, ok);
        refill();
      }
      function cancel() {
        if (!active.has(id)) return;
        active.delete(id);
        try { item.cancel(); } catch { /* The owning tab may have gone away. */ }
        finish(id, false);
        refill();
      }
      active.set(id, cancel);
      settle(picked, true);
      item.once('done', (_, state) => {
        if (!active.has(id)) return;
        let ok = false;
        try { ok = accepting() && state === 'completed' && item.getSavePath() === path; }
        catch { /* Fail closed if Electron already released this item. */ }
        done(ok);
      });
      let previous = 0;
      item.on('updated', (_, state) => {
        if (!active.has(id)) return;
        if (!accepting() || state === 'interrupted') return cancel();
        const total = item.getTotalBytes();
        if (total <= 0) return;
        const percent = Math.min(98, Math.floor(100 * item.getReceivedBytes() / total));
        if (percent > previous) {
          previous = percent;
          emit({ evt: 'download', id, name, state: 'downloading', percent });
        }
      });
    } catch {
      // Falling through without a destination would open an OS save dialog.
      event.preventDefault();
      if (picked && picked === choice) settle(picked, false);
      else if (id !== undefined) {
        active.delete(id);
        finish(id, false);
        refill();
      }
    }
  }
  for (const s of [session, ...extraSessions]) s.on('will-download', begin);
  // The trusted preview can produce a PNG only on an explicit Save frame.
  // No other shell download, including a wallpaper, has a reservation.
  shell?.session.on('will-download', (event,item,contents,frame) => {
    if (contents !== shell || frame !== shell.mainFrame || !choice || choice.url) return event.preventDefault();
    begin(event,item,contents,frame);
  });

  function setOnline(on) {
    enabled = !!on;
    if (accepting()) return refill();
    settle(choice, false);
    for (const cancel of active.values()) cancel();
    for (const id of slots.keys()) finish(id, false);
    slots.clear();
  }

  // Unused reservations point at the old folder. Release them and reserve
  // again, so the very next download lands in the new one.
  function setFolder(directory) {
    const next = typeof directory === 'string' && /^[a-z]:\\/i.test(directory) &&
      win32.normalize(directory) === directory ? directory : null;
    if (next === folder) return folder;
    folder = next;
    for (const [id, path] of [...slots]) {
      slots.delete(id);
      if (path) finish(id, false);
    }
    refill();
    return folder;
  }

  refill();
  return { reserved, saveAs, setOnline, setFolder, folder: () => folder,
    close() { closed = true; setOnline(false); } };
}

module.exports = { installDownloads, movieExtension, movieType, videoDestination };
