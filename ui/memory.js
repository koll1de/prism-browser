// One UI tab may outlive several Chromium views. Never give a replacement
// view the same native ID: old callbacks can arrive after close_browser().
function prismViews() {
  const handles = new Map(), owners = new Map();
  const background = new Map(), probes = new Map();
  let nextHandle = 0, attempt = 0;
  const delays = { off: Infinity, balanced: 15 * 60000, gaming: 2 * 60000 };

  function acquire(id) {
    if (!handles.has(id)) {
      handles.set(id, ++nextHandle);
      owners.set(nextHandle, id);
    }
    return handles.get(id);
  }

  function release(id) {
    owners.delete(handles.get(id));
    handles.delete(id);
    background.delete(id);
    probes.delete(id);
  }

  function reconcile(tabs, selected, online, now) {
    const web = new Set(tabs.filter(t => t.s === 'web').map(t => t.id));
    for (const id of handles.keys()) {
      if (!online || !web.has(id)) release(id);
      else if (id === selected) {
        background.delete(id);
        probes.delete(id);
      } else if (!background.has(id)) background.set(id, now);
    }
    const cur = online && web.has(selected) ? acquire(selected) : 0;
    return { cur, web: Array.from(handles.values()) };
  }

  function eligible(t, n, env) {
    const since = background.get(t?.id);
    return since !== undefined && env.online && !env.busy && t.id !== env.selected &&
      t.s === 'web' && !t.keepAwake && n && !n.loading && !n.back && !n.fwd &&
      t.q === n.url && sessionURL(n.url) !== null && env.now - since >= delays[env.mode];
  }

  function probe(t, n, env) {
    if (!eligible(t, n, env)) return;
    const prev = probes.get(t.id);
    if (prev && env.now - prev.start < 2000) return;
    probes.set(t.id, { id: ++attempt, url: n.url, start: env.now });
    return { cmd: 'probe_idle', tab: t.id, id: attempt };
  }

  function accept(t, n, env, msg) {
    const request = probes.get(msg.tab);
    if (!request || request.id !== msg.attempt) return false;
    probes.delete(msg.tab);
    if (msg.safe !== true || env.now - request.start >= 2000 ||
        !eligible(t, n, env) || t.id !== msg.tab || request.url !== n.url) return false;
    release(t.id);
    return true;
  }

  return {
    acquire, release, reconcile, probe, accept,
    owner: handle => owners.get(handle), handle: id => handles.get(id),
    cancel: id => probes.delete(id), cancelAll: () => probes.clear(),
  };
}

// A saved session contains addresses only. Never persist embedded credentials,
// local files, internal UI URLs, page data, or native view IDs.
function sessionURL(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const u = new URL(value);
    if (/^https?:$/.test(u.protocol) && u.hostname && !u.username && !u.password) return u.href;
  } catch { }
  return null;
}

function sessionURLs(values) {
  return Array.isArray(values) ? values.slice(0, 100).map(sessionURL).filter(Boolean) : [];
}
