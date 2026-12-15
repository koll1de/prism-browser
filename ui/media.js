// The page never owns the toolbar button, download handlers or clip controls.
function prismVideoSite(address) {
  try {
    const u = new URL(address);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
    const match = /^(?:www\.|m\.)?(youtube|tiktok)\.com$/.exec(u.hostname);
    return match?.[1] || null;
  } catch { return null }
}

function prismSeconds(text) {
  const parts = text.trim().split(':');
  if (parts.length > 3 || !/^\d{1,9}$/.test(parts[0]) ||
      parts.slice(1).some(x => !/^[0-5]?\d$/.test(x))) return NaN;
  return parts.reduce((seconds, value) => seconds * 60 + Number(value), 0);
}

function prismTikTokPost(text) {
  // Never send share parameters, fragments or short-link redirectors to
  // the native handler. A separate Rust validation runs on every selection.
  const m = /^https:\/\/(?:(?:www|m)\.)?tiktok\.com\/(@[a-zA-Z0-9._]{1,24}\/video\/[1-9]\d{0,19})\/?(?:[?#].*)?$/.exec(String(text).trim());
  return m ? 'https://www.tiktok.com/' + m[1] : null;
}

function prismTime(n) {
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map(x => String(x).padStart(2, '0')).join(':');
}

function prismMediaUI(send) {
  const film = '<svg class="ui" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4M12 2v12m-4-4 4 4 4-4"/></svg>';
  $('#star').insertAdjacentHTML('beforebegin',
    '<button id="saveTrack" class="tool" type="button" hidden aria-label="Download SoundCloud track" data-tip="Download track">' +
      '<svg class="ui" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14V5l8-2v5M9 14a3 2.5 0 1 1-3-2.5h3M17 11v9m-3.5-3.5L17 20l3.5-3.5"/></svg></button>' +
    '<button id="playTikTok" class="tool" type="button" hidden aria-controls="tikTokP" aria-expanded="false" aria-label="Play current TikTok in Prism" data-tip="Play current TikTok in Prism"><svg class="ui" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 8l6 4-6 4Z" fill="currentColor"/></svg></button>' +
    '<button id="saveVideo" class="tool" type="button" hidden aria-controls="clipP" aria-expanded="false">' + film + '</button>');
  $('#dlP h2').insertAdjacentHTML('afterend', `
    <div id="snapChoice" hidden>
      <button class="btn block" type="button" id="usePostLink">Play or save a TikTok link</button>
      <button class="btn block" id="openSnap">Copy link and open SnapTik</button>
      <p class="note">SnapTik sees your IP and any link you paste.</p>
    </div>`);
  $('#dlP').insertAdjacentHTML('afterend', `
    <div id="mediaNote" role="status" aria-live="polite" hidden></div>
    <section class="pop" hidden id="postP" role="dialog" aria-labelledby="postHeading" tabindex="-1">
      <header><h2 id="postHeading">TikTok link</h2>
        <button class="tool" id="closePost" type="button" aria-label="Close TikTok link panel">` + icon('close') + `</button></header>
      <p class="note" id="postHelp"></p>
      <input id="postLink" type="url" aria-label="Public TikTok post link" autocomplete="off" spellcheck="false"
             maxlength="2048" placeholder="https://www.tiktok.com/@name/video/…">
      <button class="btn primary block" type="button" id="postPlay">Play post</button>
      <button class="btn block" type="button" id="postSave">Save Windows MP4</button>
    </section>
    <section class="pop" hidden id="tikTokP" role="dialog" aria-labelledby="tikTokHeading" tabindex="-1">
      <header><h2 id="tikTokHeading">TikTok player</h2>
        <button class="tool" id="closeTikTok" type="button" aria-label="Close TikTok player">` + icon('close') + `</button></header>
      <video id="tikTokVideo" hidden muted controls playsinline loop preload="auto" controlslist="nodownload"></video>
      <button id="tikTokSound" hidden type="button" class="btn block">Turn on sound</button>
      <p class="note" role="status" id="tikTokStatus"></p>
      <button class="btn primary block" type="button" id="saveOriginal" disabled>Save Windows MP4</button>
      <button class="btn block" type="button" id="sourceMp4" disabled>Save unchanged source</button>
    </section>
    <section class="pop" hidden id="clipP" role="dialog" aria-labelledby="clipHeading" tabindex="-1">
      <header><h2 id="clipHeading">Save YouTube clip</h2>
        <button class="tool" type="button" id="closeClip" aria-label="Close clip editor">` + icon('close') + `</button></header>
      <div id="clipInfo"><span>Selected length</span><strong id="clipLength" aria-live="polite"></strong></div>
      <div id="clipRange">
        <div id="clipTrack"></div>
        <input type="range" min="0" step="1" id="rangeFrom" aria-label="Clip start">
        <input type="range" min="0" step="1" id="rangeTo" aria-label="Clip end">
      </div>
      <div class="clipTicks"><span>00:00:00</span><span id="clipDuration"></span></div>
      <div class="clipFields">
        <label>Start<input id="clipFrom" type="text" spellcheck="false" autocomplete="off" maxlength="14" aria-describedby="clipHelp"></label>
        <label>End<input id="clipTo" type="text" spellcheck="false" autocomplete="off" maxlength="14" aria-describedby="clipHelp"></label>
      </div>
      <p id="clipHelp" class="note">Drag the handles or enter HH:MM:SS.</p>
      <div class="clipShortcuts">
        <button id="clipMinute" type="button">1 min from playhead</button>
        <button id="clipAll" type="button">Full video</button>
      </div>
      <p id="clipError" role="alert" hidden></p>
      <button class="btn primary block" type="button" id="saveClip">Save clip</button>
    </section>`);

  const button = $('#saveVideo'), panel = $('#clipP'), bubble = $('#mediaNote');
  const song = $('#saveTrack');
  const from = $('#clipFrom'), to = $('#clipTo'), a = $('#rangeFrom'), b = $('#rangeTo');
  const action = $('#saveClip'), range = $('#clipRange');
  const play = $('#playTikTok'), player = $('#tikTokP'), video = $('#tikTokVideo');
  const status = $('#tikTokStatus'), original = $('#saveOriginal');
  const postPanel = $('#postP'), linkField = $('#postLink');
  const sound = $('#tikTokSound'), source = $('#sourceMp4');
  let preview = null, waiting;
  let attempt = 0, pending = null, selection = null, key = '', noteTimer, timeout;

  function note(message) {
    clearTimeout(noteTimer);
    const rect = (!song.hidden ? song : button.hidden ? $('#menuBtn') : button).getBoundingClientRect();
    const right = Math.max(6, Math.min(innerWidth - 300, innerWidth - rect.right));
    bubble.style.right = right + 'px';
    bubble.style.top = Math.max(0, rect.top + (rect.height - 34) / 2) + 'px';
    bubble.textContent = message;
    bubble.hidden = false;
    noteTimer = setTimeout(() => { bubble.hidden = true }, 3400);
  }

  function cancelProbe() {
    clearTimeout(timeout);
    pending = null;
    button.removeAttribute('aria-busy');
    play.removeAttribute('aria-busy');
  }

  function offerLink() {
    if (!vpn || prismVideoSite(current().q) !== 'tiktok') return;
    const direct = prismTikTokPost(current().q);
    linkField.value = direct || '';
    $('#postHelp').textContent = direct
      ? 'Prism couldn’t read the player. Use the public post from the address bar instead.'
      : 'Open the post or paste its full TikTok link here. You can play or save a public post even if the site player fails.';
    if (activePop !== postPanel) togglePanel('postP', play);
  }
  $('#closePost').onclick = () => closePops(true);
  $('#usePostLink').onclick = offerLink;
  function useLink(watch) {
    if (activePop !== postPanel || pending || !vpn || prismVideoSite(current().q) !== 'tiktok') return;
    const url = prismTikTokPost(linkField.value);
    if (!url) {
      $('#postHelp').textContent = 'Use a full @name/video/123 link.';
      return;
    }
    linkField.value = '';
    closePops();
    request(false, watch, url);
  }
  $('#postPlay').onclick = () => useLink(true);
  $('#postSave').onclick = () => useLink(false);
  linkField.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); useLink(true) } };

  function presenting(tab) {
    return !!preview && preview.tab === tab && !video.hidden && document.pictureInPictureElement === video;
  }
  function pinPreview() {
    if (!preview || !vpn || !presenting(preview.tab)) return false;
    if (!preview.pinned) {
      preview.pinned = true;
      if (window.prismHost) send({ cmd: 'pin_preview', tab: preview.tab, id: preview.id });
    }
    return true;
  }
  function stopPreview() {
    if (!preview) return;
    const { tab, id } = preview;
    preview = null;
    clearTimeout(waiting);
    sound.hidden = true;
    if (document.pictureInPictureElement === video) document.exitPictureInPicture?.().catch(() => {});
    video.onerror = video.onplaying = video.onvolumechange = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.hidden = true;
    send({ cmd: 'stop_tiktok', tab, id });
  }
  video.addEventListener('enterpictureinpicture', pinPreview);
  video.addEventListener('leavepictureinpicture', () => {
    if (!preview?.pinned || presenting(preview.tab)) return;
    // Keep an open inline player usable. A detached one has no owner panel
    // to return to, so dispose of its temporary file and stop its audio.
    if (!vpn || preview.tab !== cur || activePop !== player || player.hidden) return stopPreview();
    preview.pinned = false;
    if (window.prismHost) send({ cmd: 'unpin_preview', tab: preview.tab, id: preview.id });
  });
  new MutationObserver(() => { if (player.hidden && !pinPreview()) stopPreview() })
    .observe(player, { attributes: true, attributeFilter: ['hidden'] });
  $('#closeTikTok').onclick = () => { closePops(true); stopPreview() };
  function savePreview(unchanged) {
    if (!preview || preview.tab !== cur || activePop !== player || original.disabled) return;
    send({ cmd: 'save_video', tab: cur, id: preview.id, ...(unchanged ? { action: 'original' } : {}) });
    closePops(true);
    stopPreview();
  }
  original.onclick = () => savePreview(false);
  source.onclick = () => savePreview(true);
  sound.onclick = () => {
    if (!preview || video.hidden) return;
    video.muted = false;
    if (video.volume === 0) video.volume = 0.5;
    if (video.paused) video.play().catch(() => { status.textContent = 'Press play to continue.' });
  };
  function previewResult(msg) {
    if (!preview || preview.tab !== cur || msg.tab !== cur || preview.id !== msg.attempt ||
        activePop !== player || player.hidden) return;
    clearTimeout(waiting);
    original.disabled = source.disabled = false;
    const previewURL = window.prismHost
      ? /^prism-ui:\/\/shell\/preview\/[0-9a-f]{32}\.webm$/
      : /^file:\/\/\/[^?#]+\/\.prism-[0-9a-f]{16}\/video\.webm$/;
    if (typeof msg.url !== 'string' || !previewURL.test(msg.url)) {
      status.textContent = msg.reason || 'Preview unavailable. Try saving the original MP4.';
      return;
    }
    const owner = preview;
    video.defaultMuted = video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.onerror = () => {
      if (preview !== owner) return;
      clearTimeout(waiting);
      sound.hidden = true;
      video.hidden = true;
      status.textContent = 'Preview failed to load. Try Save Windows MP4.';
    };
    video.onplaying = () => {
      if (preview !== owner) return;
      clearTimeout(waiting);
      sound.hidden = !video.muted;
      status.textContent = 'MP4 keeps the original size and frame rate.';
    };
    video.onvolumechange = () => { if (preview === owner && !video.hidden) sound.hidden = !video.muted };
    video.hidden = false;
    status.textContent = 'Starting playback…';
    video.src = msg.url;
    waiting = setTimeout(() => {
      if (preview === owner && !video.currentTime) status.textContent = 'Press play or save the Windows MP4.';
    }, 10000);
    video.play().catch(error => {
      if (preview !== owner || video.hidden) return;
      if (error?.name === 'NotSupportedError') { video.onerror(); return }
      status.textContent = 'Press play to watch the preview.';
    });
  }

  function reset() {
    cancelProbe();
    // Runs before the native tab sync, even if the PiP event is still queued.
    if (!pinPreview()) stopPreview();
    selection = null;
    bubble.hidden = true;
    linkField.value = '';
    if (activePop === panel || activePop === player || activePop === postPanel) closePops();
  }

  function navigate(tab) {
    if (preview?.tab === tab) stopPreview();
    if (tab === cur) reset();
  }

  function soundCloud(t) {
    return !!window.prismHost && vpn && t.s==='web' && /^https:\/\/(?:www\.)?soundcloud\.com\//i.test(t.q);
  }
  song.onclick=()=>{
    const t=current();
    if (!soundCloud(t) || t.id!==cur) return;
    closePops();
    send({cmd:'soundcloud_download',tab:cur});
  };
  function refresh() {
    if (preview && (!vpn || !tabs.some(t => t.id === preview.tab && t.s === 'web' && t.q === preview.address))) {
      stopPreview();
    }
    const t = current(), site = vpn && t.s === 'web' && prismVideoSite(t.q);
    if (song.hidden !== !soundCloud(t)) song.hidden = !soundCloud(t);
    const next = site ? t.id + ':' + t.q : '';
    if (next === key && site) return;
    if (next !== key) reset();
    key = next;
    if (button.hidden !== !site) button.hidden = !site;
    if (play.hidden !== (site !== 'tiktok')) play.hidden = site !== 'tiktok';
    if ($('#snapChoice').hidden !== (site !== 'tiktok')) $('#snapChoice').hidden = site !== 'tiktok';
    if (!site) return;
    button.dataset.tip = site === 'tiktok' ? 'Save TikTok as a Windows MP4' : 'Save YouTube clip';
    button.setAttribute('aria-label', button.dataset.tip);
  }

  function request(snap, watch = false, url = null) {
    const site = prismVideoSite(current().q);
    if (!site || !vpn || pending || ((snap || watch) && site !== 'tiktok')) return;
    if (activePop === panel) { closePops(true); return }
    if (activePop === player && watch) { closePops(true); stopPreview(); return }
    closePops();
    if (watch || preview?.tab === cur || !pinPreview()) stopPreview();
    bubble.hidden = true;
    pending = { tab: cur, id: ++attempt, site, snap, watch, url };
    (watch ? play : button).setAttribute('aria-busy', 'true');
    timeout = setTimeout(() => {
      cancelProbe();
      note('No video found. Open or play a video first.');
      if (site === 'tiktok' && !snap) offerLink();
    }, 3500);
    send(url ? { cmd: 'select_post', tab: cur, id: attempt, url }
             : { cmd: 'probe_media', tab: cur, id: attempt });
  }
  button.onclick = () => request(false);
  play.onclick = () => request(false, true);
  addEventListener('keydown', e => {
    if (!play.hidden && e.altKey && !e.ctrlKey && !e.repeat && e.code === 'KeyP') {
      e.preventDefault(); play.click();
    }
  });
  $('#openSnap').onclick = () => request(true);
  $('#closeClip').onclick = () => closePops(true);

  function update(start, end, keepText = false) {
    const max = selection.duration;
    const valid = Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 0 && end <= max && start < end;
    action.disabled = !valid;
    $('#clipError').hidden = valid;
    $('#clipLength').textContent = valid ? prismTime(end - start) : '—';
    if (!valid) {
      $('#clipError').textContent = 'Use HH:MM:SS, with the end after the start and within the video.';
      return;
    }
    if (!keepText) { from.value = prismTime(start); to.value = prismTime(end) }
    a.value = start;
    b.value = end;
    a.setAttribute('aria-valuetext', prismTime(start));
    b.setAttribute('aria-valuetext', prismTime(end));
    range.style.setProperty('--from', (start * 100 / max) + '%');
    range.style.setProperty('--to', (end * 100 / max) + '%');
    // Keep an overlapping thumb reachable at either end of a long video.
    a.style.zIndex = end === max ? '2' : '1';
    b.style.zIndex = end === max ? '1' : '2';
    action.textContent = start === 0 && end === max ? 'Save full video' : 'Save clip';
  }
  function minute() {
    const start = Math.min(selection.position, selection.duration - 1);
    update(start, Math.min(start + 60, selection.duration));
  }
  $('#clipMinute').onclick = minute;
  $('#clipAll').onclick = () => update(0, selection.duration);
  a.oninput = () => update(Math.min(+a.value, +b.value - 1), +b.value);
  b.oninput = () => update(+a.value, Math.max(+a.value + 1, +b.value));
  range.onclick = e => {
    if (!selection || e.target === a || e.target === b) return;
    const r = $('#clipTrack').getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    const t = Math.round(ratio * selection.duration);
    if (t <= (+a.value + +b.value) / 2) update(Math.min(t, +b.value - 1), +b.value);
    else update(+a.value, Math.max(t, +a.value + 1));
  };
  for (const field of [from, to]) {
    field.oninput = () => update(prismSeconds(from.value), prismSeconds(to.value), true);
    field.onblur = () => {
      if (!action.disabled) field.value = prismTime(prismSeconds(field.value));
    };
    field.onkeydown = e => {
      if (e.key === 'Enter' && !action.disabled) { e.preventDefault(); action.click() }
    };
  }
  action.onclick = () => {
    if (!selection || cur !== selection.tab || activePop !== panel) return;
    const start = prismSeconds(from.value), end = prismSeconds(to.value);
    update(start, end);
    if (action.disabled) return;
    send({ cmd: 'save_video', tab: cur, id: selection.id, start, end });
    selection = null;
    closePops(true);
  };

  function result(msg) {
    if (!pending || msg.tab !== cur || msg.tab !== pending.tab || msg.attempt !== pending.id) return;
    const { id, site, snap, watch, url } = pending;
    cancelProbe();
    const hasPost = site === 'tiktok' &&
      /^https:\/\/www\.tiktok\.com\/@[\w.]{1,24}\/video\/[1-9]\d{0,19}$/.test(msg.link);
    const validPlayer = msg.playbackError === true
      ? hasPost && msg.duration === 0 && msg.position === 0
      : Number.isFinite(msg.duration) && msg.duration > 0 &&
        Number.isFinite(msg.position) && msg.position >= 0 && msg.position <= msg.duration;
    if (site !== msg.site || !validPlayer || (url && url !== msg.link)) {
      note(site === 'tiktok' ? 'No video found. Open the TikTok post and try again.' : 'No video found. Open or play a video first.');
      if (site === 'tiktok' && !snap) offerLink();
      return;
    }
    if (watch) {
      if (!hasPost) { note('Open the TikTok post and try again.'); return }
      preview = { tab: cur, id, address: current().q, pinned: false };
      status.textContent = 'Preparing preview…';
      original.disabled = source.disabled = true;
      waiting = setTimeout(() => {
        if (preview?.id !== id) return;
        send({ cmd:'stop_tiktok', tab:cur, id });
        original.disabled = source.disabled = false;
        status.textContent = 'The preview timed out. Try saving a Windows MP4.';
      }, 320000);
      togglePanel('tikTokP', play);
      send({ cmd: 'play_tiktok', tab: cur, id });
      return;
    }
    if (snap) {
      if (!hasPost) return;
      const link = msg.link, owner = key;
      if (!navigator.clipboard) { note('Clipboard unavailable. Copy the link from TikTok.'); return }
      navigator.clipboard.writeText(link).then(() => {
        if (owner === key && vpn) window.__prism.on({ evt: 'popup', url: 'https://snaptik.app/' });
      }).catch(() => note('Could not copy the link. Copy it from TikTok.'));
      return;
    }
    if (site === 'tiktok') {
      send({ cmd: 'save_video', tab: cur, id });
      return;
    }
    selection = { tab: cur, id, duration: Math.ceil(msg.duration), position: Math.floor(msg.position) };
    a.max = b.max = selection.duration;
    $('#clipDuration').textContent = prismTime(selection.duration);
    minute();
    togglePanel('clipP', button);
  }
  refresh();
  return { refresh, reset, navigate, presenting, result, previewResult, note };
}
