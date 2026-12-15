// CEF draws each site's view above the shell, including its DOM top layer.
// Keep the original panel elements in place (especially the modal and its
// focus trap) and reserve a disjoint part of #page for their visible bounds.
(() => {
  if (!new URLSearchParams(location.search).has('native')) return;

  const style = document.createElement('style');
  style.textContent = `
    /* Override the prototype's inline anchor coordinates only while docked.
       A definite height keeps async lists from growing over the native view. */
    .native :is(.pop, #context, #edit)[data-prism-dock] {
      position: fixed !important;
      inset: var(--dock-y) auto auto var(--dock-x) !important;
      margin: 0 !important;
      width: var(--dock-w) !important;
      height: var(--dock-h) !important;
      max-width: none !important;
      max-height: none !important;
      overflow: auto;
      overscroll-behavior: contain;
      -webkit-app-region: no-drag;
    }
    .native #context[data-prism-dock] {
      height: auto !important;
      max-height: var(--dock-h) !important;
    }
    .native #edit[data-prism-dock] .actions { flex-wrap: wrap }
    .native [data-prism-dock] .itemlist,
    .native #dlP[data-prism-dock] #dlList { max-height: none }
    .native body:has([data-prism-dock]) #view { opacity: 1 }
  `;
  document.head.append(style);

  const docked = new Set();
  function place(node, x, y, w, h) {
    docked.add(node);
    node.dataset.prismDock = '';
    for (const [key, value] of Object.entries({ x, y, w, h })) {
      node.style.setProperty('--dock-' + key, value + 'px');
    }
  }

  window.prismPageRect = function (r, webVisible) {
    const page = {
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height),
    };
    const dialog = document.getElementById('edit');
    const menu = document.getElementById('context');
    const live = webVisible && page.w > 0 && page.h > 0;
    const panel = live && (dialog.open ? dialog : activePop && !activePop.hidden && activePop);
    const context = live && !menu.hidden && menu;
    for (const node of docked) {
      if (node === panel || node === context) continue;
      delete node.dataset.prismDock;
      for (const key of ['x', 'y', 'w', 'h']) node.style.removeProperty('--dock-' + key);
      docked.delete(node);
    }
    if (!panel && !context) return page;

    // Always compute from the unmodified DOMRect. Resizing across the
    // breakpoint or opening a second menu can never compound a previous inset.
    const gap = 8;
    const side = page.w >= 760;
    const w = side ? (dialog.open ? 380 : panel ? 340 : 280) : page.w;
    const h = side ? page.h : Math.min(420, Math.floor(page.h * 0.55));
    const x = page.x + page.w - w;
    const y = page.y + page.h - h;
    if (side) page.w -= w + gap;
    else page.h = Math.max(1, page.h - h - gap);

    // A context menu can originate inside a bookmark list or a modal field.
    // Share one dock and keep both independently scrollable.
    if (panel && context) {
      const menuHeight = Math.min(240, Math.floor((h - gap) / 2));
      place(panel, x, y, w, h - gap - menuHeight);
      place(context, x, y + h - menuHeight, w, menuHeight);
    } else {
      place(panel || context, x, y, w, h);
    }
    return page;
  };
})();
