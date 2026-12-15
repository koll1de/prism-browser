# Prism Chromium for Windows

This experimental Windows x64 build uses Prism’s interface and Rust filtering, media selection and download checks with a pinned Electron runtime. Chromium renders each page directly. Opening a page and scrolling through a feed do not start a downloader or convert videos. The manual preview and download buttons remain independent.

## Get the test build

1. A push to `main` runs **Prism Chromium (Windows)** on standard GitHub-hosted runners. The job builds the Rust companion and verifies the upstream Electron download against a pinned SHA-256 and the official release manifest. No full Chromium checkout is required.
2. On the public branch, download **Prism-Chromium-kit-windows-x64** with the corresponding run number from the successful workflow. Use the artifact for your exact commit. Extract it into a new local directory.
3. In the extracted directory, run `& '.\Prepare-Prism.ps1'` from Windows PowerShell. It downloads the official runtime, assembles the package and verifies every file against the build manifest. This requires internet access. If verification fails, discard the incomplete package.
4. Open `Prism-Portable\prism.exe` beside the extracted directory. The script does not launch the browser or overwrite another installation.

Private builds and builds with explicit public distribution enabled via `PRISM_CHROMIUM_PUBLIC_ARTIFACT=true` retain the complete runtime instead. Only enable that option after checking distribution rights.

## Verify playback

The Windows test serves synthetic WebM and MP4 clips over loopback and withholds the second half of each file. Packaging requires advancing video frames for both formats, H.264 support, decoded AAC audio and a clean exit. The Actions summary reports first-frame times. The test does not contact TikTok or measure internet latency.

Before switching installations, try these checks in the portable browser.

- Scroll through several public TikTok posts, unmute and scroll again. Confirm the new post plays in place and the old audio stops. The manual player and download list should stay closed.
- Open the menu and switch tabs. Check that the selected post remains visible beside the panel.
- Save a TikTok with the download arrow and try a short YouTube selection. Confirm the right post and clip times.

## Profile and limitations

The test uses a separate profile under `%LOCALAPPDATA%\Prism Chromium`. It does not import cookies, passwords or bookmarks from the existing CEF installation. Both versions use the Windows Downloads folder. Sites requiring a protected media module, unusual codecs or restricted sign-in flows may behave differently. Camera, microphone, location and notifications ask once per site. Screen capture is disabled in this build.

Only the packaged interface has an IPC bridge. Sandboxed web views use context isolation and a separate session without Node integration or shell access. The Rust helper receives messages over anonymous pipes. It handles filter decisions, validated post selections and file staging.

DNS lookups go to Quad9 over HTTPS, so the router and internet provider can't read site names from them. If Quad9 can't be reached, Chromium falls back to Windows DNS. Shield updates cached filter lists only when requested. Requests are checked against the ad, tracker and malware lists. A small built-in list also blocks known analytics hosts such as Google Analytics, DoubleClick and the Facebook pixel, and Prism strips their cookies. That list applies when another site loads those hosts, so their own websites and dashboards (Google Analytics, Sentry, Mixpanel) still open. Facebook's login and embed SDK loads, its pixel does not. YouTube's watch-time reports are allowed because watch history and resume positions depend on them. YouTube's diagnostics and ad reports stay blocked. Other third-party requests (CDNs, sign-in providers, bot checks, embeds) are allowed unless a list blocks them. Bot checks from DataDome are exempt from the ad and tracker lists, because sites such as SoundCloud reject likes and sign-ins without them. A counter records blocked requests, including retries. A site can still record the requests needed to serve its pages or videos.

- Use the full screen button or F11 on an open web page. A site's own full screen button works too. Click **Exit full screen** in the slim top strip, press Escape, or use F11 again to leave.
- Ctrl+T opens a tab, Ctrl+W closes it, and Ctrl+Shift+T reopens the most recently closed tab. Ctrl+Tab and Ctrl+Shift+Tab cycle in either direction. Ctrl+L selects the Home search field or the address bar. Ctrl+plus, Ctrl+minus and Ctrl+mouse wheel zoom a page. Ctrl+0 resets it.
- Links that ask for a new tab open as tabs. A click on the selected page can also open a sized popup window for sign-in, payment or sharing. Its title shows the origin it loaded. A popup can open one more window, for example a Google sign-in from a site's own login window. Popups stay open while you switch tabs. They close with the tab that opened them, when that tab goes to another address, and when browsing is paused.
- Background tabs and service workers keep loading and playing. Their requests pass the same filters.
- Fullscreen and copy buttons work without a question. Camera, microphone, location, notifications and clipboard reading ask once per site and Prism forgets the answer when it closes. USB, serial, HID, screen sharing and cross-site cookie access are refused.
- Links to other apps open only for a short list of schemes (mail, phone, Spotify, Discord, Steam, Telegram, magnet, Zoom, Teams, Roblox) and only after a question. Every other scheme is refused.
- Right-click a page for the usual menu: open a link in a new tab, copy, paste, search the selection, save an image, reload, print and Inspect. Videos keep their own menu.
- PDF links open in Chromium's PDF viewer inside the tab. Ctrl+P prints the page.
- A page with unsaved changes asks "Leave this page?" before a reload, a link or a new address replaces it.
- The back and forward buttons on a mouse work.
- Ctrl+F turns the address bar into a search of the open page. Enter goes to the next match, Shift+Enter to the previous one, Escape closes it.
- Open tabs come back after a restart. Prism stores their addresses on this device, never page contents. Switch it off under Memory saver.
- Pages open over HTTPS. When a site has no working https:// version, Prism asks before it opens the http:// page. Local addresses such as routers, printers and `localhost` are left alone.
- Prism removes tracking parameters such as `utm_source`, `fbclid` and `gclid` from addresses you open, and YouTube's and Spotify's `si` share IDs. A site with blocking switched off keeps them.
- **New private tab** (menu, or Ctrl+Shift+N) opens a tab with its own in-memory session. Its cookies, site storage and cache never reach the disk, it stays out of history, tab restore and Reopen closed tab, and links it opens are private too. When the last private tab closes, Prism wipes that session and the site permissions given in it. Downloads you save stay in your folder. Extensions don't run in private tabs.
- Right-click a video for **Previous frame**, **Next frame** and an A-B loop: **Loop from** the current time, **Loop until** a later time, **Clear loop**. Frame steps use the frame length measured while the video plays, or 1/30 s before that. **Picture in picture** keeps the video on top of other apps, such as an editor.
- Right-click a page and choose **Pick a colour** to sample any pixel on screen. The hex value goes to the clipboard. The page never sees it.
- The Downloads panel can send this session's downloads to another folder, for example a project folder. Prism forgets it when it closes. YouTube clips made with the Rust helper still go to Downloads.
- The shield panel shows the camera, microphone, location and notification answers you gave the open site, with a button to reset them. **Forget this site** deletes its cookies and stored data and signs you out there.
- Some TikTok edits are saved with the file's index at the end, and TikTok's web player answers "We're having trouble playing this video". Prism then plays the post's file directly in the same place. For a post opened from a feed or profile it requests that post's page from TikTok to find the file.
- A sign-in page cannot open the Windows passkey dialog on its own. Electron has no passkey autofill list, so pages are told that list is unavailable. A "Sign in with a passkey" button still opens the dialog.
- Not supported by this engine: Widevine video and music (Netflix, Spotify, Disney+, Prime Video). Electron ships without it.
- WebRTC calls use the default public network interface. Pages cannot read local network addresses.
- The shield panel on SoundCloud still shows **Retry SoundCloud sign-in**. It now only reloads the tab.

## Protected SoundCloud playback on Windows

Press **Play** on a public track. If SoundCloud reports a protected playback error, Prism pauses any automatic skip and starts the [SoundCloud widget](https://developers.soundcloud.com/docs/api/html5-widget/) for the selected song. SoundCloud’s bottom bar shows the track and controls playback. Prism clears the matching warning once the widget clock advances. If the bar is unavailable, the widget appears in the tab instead. Closing the tab stops playback.

Use **Previous**, **Next**, the timeline or the player on Home. At the end of a song Prism uses the surrounding tracks or SoundCloud’s queue. An active background queue can still request tracks, covers and audio through Shield. Switching songs, stopping playback and closing the tab are separate actions.

On SoundCloud the music button beside the address bar uses the selected song’s **Download file** action. If the song is outside the visible list, open its track page. [SoundCloud downloads](https://help.soundcloud.com/hc/en-us/articles/115003448787-Downloading-tracks) require sign-in and permission from the uploader. The button skips external purchase links and never saves the playback stream. The file goes through Prism’s regular download and scanning process.

The widget uses the installed Microsoft Edge WebView2 Runtime in a separate InPrivate session. Prism passes the public artist and track path and the volume. It does not import cookies, passwords, private sharing links or subscription access. SoundCloud and Windows media services handle protected playback. Some songs may have a shorter preview, a different quality setting or no public embed. This feature does not add protected playback to other sites.

The build uses the Windows x64 .NET Framework compiler and the pinned Microsoft WebView2 SDK from NuGet. Only the player, loader, managed binding and SDK license go into the package. Developers can pass a verified local SDK archive to `soundcloud/Build-Player.ps1` with `-SdkArchive`. Prism checks file hashes before starting the player. Shield checks widget requests, including the license endpoint, without reading license payloads.

For an offline regression test, run `test-soundcloud.cjs` as `resources/app/main.cjs` in a disposable copy of the package. It generates a local Likes grid, simulates license failures and checks the downloaded WAV byte for byte. It writes results to `soundcloud-test-*/result.txt` in that copy.

## Home backgrounds

In **Customize Home**, choose **Black**, **Graphite**, **Image** or **Video**. Image and Video each keep one local wallpaper. Your wallpaper stays behind the toolbar and tabs when you search or open a website. Blue and copper reflections follow the curved edges of the frame, search field, shortcut tiles and panels. The toolbar and tabs keep their own icons and the original animated tab lens.

With **Image** or **Video** selected, use **Frame opacity** for the dark area behind the tabs and toolbar. **Button opacity** changes the backgrounds of the search bar, tabs, pinned sites and buttons. Both sliders run from 0% (clear) to 100% (solid). Prism saves the two values on this device. **Reset** restores the Home defaults and keeps both wallpapers available.

Import a PNG, JPEG or WebP of up to 20 MB and 67 megapixels, or a playable MP4 or WebM of up to 250 MB and 4K. Prism stores a resized image or a local copy of the video with a still frame. **Change** replaces the selected slot. **Remove** deletes the stored copy and leaves the original file alone.

The Home clock and date invert the wallpaper beneath each character and catch a soft silver highlight. They adjust for contrast on gray backgrounds. Video wallpapers loop silently on Home. Opening a website freezes the wallpaper in place until you return to Home. Hiding the window, entering fullscreen, turning off **Animations** or using reduced motion also stops wallpaper playback.

## Now playing

The player appears in the lower right of Home while another tab plays media. Opening a website hides it without interrupting playback. After you pause from Home you have nine seconds to select **Resume** there. Closing the tab, finishing the track, pausing at the source or leaving Home dismisses the paused card. You can still resume from the source tab. Numbers distinguish matching service icons when several sources are playing.

Select the title or cover to open its tab. Drag the straight progress bar to seek, or use the down arrow to minimize. When several tabs play at once, select a source icon to expand it. The **+1** or **+2** button returns to the list without stopping the other tabs. Short windows start with compact icons to keep search accessible.

The player uses one source per tab. Controls depend on what the website exposes. Standard audio and video elements support playback, volume and seeking when a duration is available. If a site exposes track controls, those replace the ten-second skips. A live stream or embedded player may offer only mute and a link back to its tab. Sites may require sign-in, a license or a protected media module. Artwork comes from pixels already readable in the page. Otherwise Prism uses a local icon. Wallpaper videos never join this list.

For the offline player check, use a temporary copy of the assembled package with `tools/chromium/test-player.cjs` as `resources/app/main.cjs`. Its two local tracks exercise real playback and controls with audio output muted. The check writes results in a disposable `player-test-*` directory.

## Video menu

Right-click a video for Loop, Show all controls, frame capture and picture-in-picture. Shift + right-click leaves the gesture with the site. On a page with several players, the menu controls the one under the pointer. The Home wallpaper is excluded.

You can switch tabs while watching a local TikTok preview in picture-in-picture. Closing the source tab or navigating it to another page ends the preview. Exiting picture-in-picture also ends the preview if its panel has already closed.

Open in new tab, Save video as and Copy video address require a direct web address. Streaming players often use temporary media objects instead. Protected content, live streams and site permissions can limit individual actions. Saving a frame briefly pauses playback while you pick the PNG destination. Both save commands use Prism’s normal scanning and file conflict handling in the folder you choose.

After you confirm Save As, you can switch tabs. Leave the source page open while the transfer starts. For a direct address without a file extension, enter a name and Prism adds the extension from the response format. A conflicting extension or unrecognized format stops the save. If the site takes longer than 15 seconds to start a transfer, try again. A late reply cannot start a second download in your default folder.

Block elements starts a picker in the current document. Select an element to hide it, press Escape to cancel or choose Undo immediately afterward. Reloading clears those changes. Inspect opens Chromium’s developer tools for the website. These two commands are unavailable in Prism’s private preview.

## Extensions

Open **Extensions** from the puzzle button or menu. Choose **Open Chrome Web Store**, select a listing, reopen **Extensions**, and click **Download & review**. Alternatively, paste the listing URL or ID directly. Opening the Store or downloading a package contacts Google. No automatic Store checks run.

New installations require the offline ClamAV setup below. Prism verifies both CRX3 signatures and the extension ID, scans extracted files locally and asks you to review the requested access. Extensions can read or change pages and transmit data. A clean scan cannot establish that an extension respects your privacy. Only install extensions you trust. Packages are stored under the local Prism profile and verified again on activation. Reload open pages after enabling, disabling or removing an extension. Remove and reinstall to update.

[Electron supports a subset of Chrome extension APIs](https://www.electronjs.org/docs/latest/api/extensions). Content scripts and simple HTML popups can work. Chrome's own install button, arbitrary background networking, native messaging and proxy-based VPN extensions are unavailable. For a local regression check, use a disposable copy of the packaged runtime with `test-addons.cjs` as its `resources/app/main.cjs`. It creates a temporary profile, exercises a local extension on loopback and writes `addons.txt` alongside the test entry point. The test simulates the Store and scanner and checks Home backgrounds and fullscreen controls.

## Download checks

The standard build uses Defender. For a local offline installation build only the companion with `cargo build --offline --locked --release -p prism-core --features offline-clamav`. This feature excludes the Defender module. The browser does not modify Windows protection settings.

Place the verified portable ClamAV installation in `offline-av` beside the application directory, with official databases in `offline-av/db`. The trusted application folder `resources/app` must include `offline-av.json` with the lowercase SHA-256 of this build's `prism-core.exe` under `helper` and an object named `files`. Map each scanner DLL, `clamscan.exe`, `freshclam.exe`, `certs/clamav.crt` and the local `freshclam.conf` to its lowercase SHA-256. Derive runtime pins from the vendor-verified archive. Use only the official database mirror, local paths and no command hooks. Keep this installation-specific manifest out of version control.

**Downloads → Update virus definitions** starts FreshClam manually. The update contacts ClamAV and reveals your IP. File scans run locally. Refresh at least weekly. A daily database older than 14 days, failed verification, scan errors or files larger than 1,800 MiB leave the download held. A clean result cannot guarantee safety.

Treat this as a test browser until the new integration has been reviewed for security. The portable runtime does not update automatically. Keep the release and checksum pins current. See [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security) and [release settings](https://github.com/electron/electron/blob/main/build/args/release.gn).
