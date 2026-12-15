# Prism browser handoff

The user is continuing an existing interactive browser UI. The baseline is revision 9. The small triangle and “Prism” text have been removed from the top bar. The animated glass prism above the clock stays.

## Start here

1. Open the extracted `Prism` directory in Claude Code. The project root contains this file, `build.cjs` and `shell.html`.
2. Open `browser-prototype.html` in a desktop browser for the working preview. It runs offline as a single file. A local server and package installation are optional.
3. Edit the source listed below. Run `node build.cjs` from the project root and refresh the preview. The build overwrites `browser-prototype.html`, so edits made only to that file will disappear. Keep it as the downloadable deliverable.
4. For a first look in Claude Code, ask “Read the handoff, run the build, and show me where to change the Home tab. Leave the design alone until I describe the change.”

Node.js 22 was used for this handoff. The build uses only Node's built-in modules. The generated HTML contains several megabytes of encoded assets. Read the small source files when working on the UI.

## Where to edit

| Change | Files and entry points |
| --- | --- |
| Toolbar, sidebar, tab structure | `shell.html`, `chrome.css` and `browser.js` → `drawTabs()`, `drawNav()`, `setLayout()` |
| Clock, date, crystal, search and favorites | `pages.js` → `homePage()`, `tickClock()`, `pinnedSites()` and `home.css` |
| Selected Home tab, glass rim and motion | `glass.css` and `motion.js` → `attachGlass()`, `glassTick()`, `settleDock()` |
| Tab state, navigation and address handling | `browser.js` → `makeTab()`, `resolve()`, `navigate()`, `draw()` |
| Demo sites, search previews and animation viewer | `pages.js` → `content()`, `pinView()` and `content.css` |
| Menus, settings, dialogs, tooltips and right-click | `panels.js`, `overlays.js`, `menus.css` and `shell.html` |
| Icons and responsive rules | `icons.js` and `small.css` |

`build.cjs` embeds the styles, scripts, fonts and media in the HTML. Script order matters because the files share the same scope. The last stylesheet is `glass.css`. Keep real text editable and escape user values with `esc()` when inserting them into HTML strings.

## Design choices to preserve

- Use pure black for the default Home background and top bar. Leave the top center empty. Keep Frankfurt free of a status dot. Avoid the middle dot character U+00B7 everywhere.
- Keep the animated prism, clock, date, search and favorites centered in that order. Favorites belong below search. At 880 px and wider the default layout uses vertical tabs. Narrow windows switch to horizontal tabs.
- Use the embedded Minecraft regular face for UI text and the bold face for headings and the active tab. Include hover labels, menus, pop-ups, validation and context menus. Use `data-tip` and accessible labels for controls. Native `title` tooltips bypass the custom font.
- Preserve the original silver house, dark lens, glass edge and looping rainbow highlights. The Home close button appears on hover or keyboard focus and remains available on touch. Respect reduced motion.
- Keep the interface restrained. For visual changes, use one strict reviewer when available. Rate how generic or AI-generated it looks out of 10, where lower is better, and finish against custom browsers out of 10, where higher is better.

## Interaction and assets

Press `/` outside a text field to focus Home search or the address bar. Use the star to add a bookmark and right-click a favorite to edit it. A fresh profile opens one Home tab with no bookmarks. The animation remains available from **Menu → Home button animation**. Settings and bookmarks use `prism.v1.settings` and `prism.v1.bookmarks` in local storage. History is session-only. The native app also supports opt-in restoration of tab URLs.

`home-glass.jpg` supplies the reference artwork. `prism-loop.webp` is the five-second Home loop. `poster.webp` is its static viewer frame. `spectra.webp` supplies other tabs' highlights. The 72 frames in `optics/` animate the central prism. `alpine.txt` contains the optional wallpaper. All four OTF files are needed for the regular, bold and extended glyphs.

## Scope and testing

This is a front-end prototype. Sample sites, search results, VPN, tracker counts and download scanning are simulations. Explicit external links can open in the host browser. The animation viewer can save the actual WebP. No browser engine or VPN service is included.

For an optional Chromium regression run, install the test dependencies once and run the suite from the project root.

```sh
npm install
npx playwright install chromium
npm test
```

`npm test` rebuilds the HTML, exercises 14 interaction scenarios and checks overlays and fonts. Screenshots go to `test-output/`. For a quick manual check, try a desktop window and a 360 px phone viewport. Switch tabs, focus search with `/`, open a menu, hover a shortcut and inspect the animation across the loop boundary.
