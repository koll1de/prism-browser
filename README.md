# Prism

Prism is a privacy browser for Windows. It blocks ads and trackers, and it encrypts DNS lookups through Quad9. Before you can open a download, Prism scans it with Microsoft Defender or ClamAV.

Chromium renders the pages while a Rust program beside it checks requests against the EasyList, uBlock Origin and malware-filter lists and handles downloads.

Prism collects no data about you. I left analytics and crash reporting out of the code, and you can read the source to check. I list the hosts Prism contacts by itself in the table under "Expected network activity". Chromium, Windows and the sites you visit make their own connections.

Of the two builds in this repository, I run the Electron one in [`tools/chromium`](tools/chromium/README.md) as my own browser, so start there.

## What works in the first version (CEF)

- A new profile opens one Home tab with no bookmarks. Use the star to add one. Existing personal bookmarks are preserved.
- Real websites load in tabs. Back, forward, reload and stop all work, and pop-ups open as tabs.
- Searches go to DuckDuckGo. Nothing you type is sent anywhere while you type.
- Prism checks web requests against its loaded ad, tracker and malware filters before loading resources. The lists load asynchronously. On first launch there may be no rules until the downloads finish.
- The shield counts **blocked requests**. A page can retry the same request many times. A count of 40 does not mean 40 different tracking companies. The toolbar combines ad, tracker and threat blocks. The shield separates them for the current page. The session total also includes background worker requests.
- Prism displays a warning for sites that match its malware or phishing lists. Protection reports how many filter lists are loaded and up to date. A failed list update keeps the prior usable copy.
- Prism requests DNS over HTTPS through Quad9. WebRTC uses the default public interface only, so calls work and pages cannot read local network addresses. The Network panel shows whether Chromium accepted both DNS preferences. Actual DNS traffic has not been verified.
- Prism stages downloads and requests a Microsoft Defender scan before giving a file its final name. Inconclusive scans and detected files that remain on disk are held in `Downloads\Prism - Held files` with the suffix `.prism-hold`. Failed moves may leave a file in its temporary directory. Only a completed clean scan enables Reveal. Check Windows Security for detections. No scanner can guarantee a file is safe.
- Network shows Direct or Paused. Pause browsing closes web views and cancels downloads. Unsaved work may be lost. Resuming reloads tabs on demand. Other applications and background network activity such as a filter update may still use the network.
- Menus and bookmark dialogs sit beside the live web page, or below it in narrow windows. Closing the panel restores the full page area.
- The window has no system frame. The buttons in your design minimize, maximize and close it, and you drag the window by the top bar.
- Shortcuts: Ctrl+T, Ctrl+W, Ctrl+L, Ctrl+R / F5, Alt+Left / Alt+Right.

## Video downloads

To try the controls offline, open [the interactive preview](tools/media/preview.html) in a browser. It uses sample metadata. The preview never downloads a video or opens a third-party site.

On TikTok or YouTube, use the download icon beside the bookmark star. A click checks the current main page for a visible player. When the video is ambiguous or unavailable, Prism shows a short message. Downloads use public links without browser cookies. Use this feature for videos you have permission to save.

- On TikTok, the **download arrow** saves a Windows-compatible MP4. Prism uses yt-dlp for the public post, keeps compatible H.264 and AAC tracks, and converts incompatible tracks locally when needed. If playback fails, Prism can still use an identifiable post with a failed player or a visible playback error. Open the post itself if the feed is ambiguous.
- If Prism cannot identify the player, it offers the current post address or a field for a full public TikTok link. This is also available from **Downloads > Play or save a TikTok link**. Share parameters are removed. A second click confirms that specific post.
- The **play button** beside the arrow opens a separate Prism player for that post. It fetches the public MP4 on request, then uses FFmpeg locally to make a temporary VP9/Opus preview. Preview limits are 10 minutes and 150 MiB. Choose **Save Windows MP4** for compatibility or **Save unchanged source** to retain the original tracks. Both go through Prism's normal download scan. Closing the panel cancels preview preparation and requests cleanup. A crash or locked file can leave temporary files behind.
- The separate **Downloads > Copy video link and open SnapTik** action copies the public link and opens the SnapTik homepage. Paste the link only if you want to share it with that site.
- On YouTube, drag the two handles or type hours, minutes and seconds. The selection starts at the playhead and defaults to up to one minute. For example, enter `01:30:00` and `01:31:00` for one minute. Use **Full video** to select the entire video.
- Clips request a bounded section from direct HTTPS streams and check the resulting duration. Segmented playlists can seek inaccurately and are excluded for clips. An unsupported clip fails without retrying as a full download. Servers determine the actual bytes transferred. Login-only, protected, live and some other streams are unavailable. Download time depends on network speed and video encoding.
- Up to two video jobs can run at once. Cancel a video in Downloads. The Windows build includes yt-dlp, Deno, FFmpeg and ffprobe. Versions, hashes and license notices are in `tools/media`.

For in-page H.264 and AAC playback on Windows, try the [Prism Chromium test build](tools/chromium/README.md). It pairs Prism's existing interface and Rust tools with a prebuilt Chromium runtime. The regular Windows build still uses stock CEF. A separate [custom CEF workflow](tools/streaming/README.md) requires a large remote builder.

## Memory saver

Background links wait to load until you select them. Under Menu > Memory saver, you can also turn on two independent features.

- **Idle tabs** defaults to Off. Balanced checks after 15 minutes in the background. Gaming checks after 2 minutes and pauses the tab highlight animation on web pages. Keep this tab awake exempts the current tab.
- **Restore tabs on startup** defaults to Off. When enabled it stores up to 100 HTTP(S) addresses in the local profile, including query strings. The Home page opens first. Each saved page loads afresh when selected. Disabling restore removes the saved list.

Automatic unloading targets untouched, static reading pages. The browser skips active tabs, forms, media, script-heavy pages, navigation history and downloads. It requires a positive response from a short-lived page check. An unloaded tab reloads from its URL, so keep important work awake. These checks cannot detect all unsaved state. See [the Windows benchmark](tools/benchmark/README.md) to compare launch time and RAM under a specific workload.

## Not done yet

- **Built-in VPN.** There is no WireGuard tunnel, Frankfurt endpoint, automatic reconnect or VPN kill switch. Prism uses the current system connection and does not hide your public IP.
- No browser extensions yet.
- No automatic updates. Rebuild when a new Chromium version comes out (see "Updating Chromium").

## Build it on Windows

You need four free tools. Open **PowerShell** and run these one at a time:

```powershell
winget install Rustlang.Rustup
winget install Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
winget install Kitware.CMake
winget install Ninja-build.Ninja
```

Restart the PC once these finish.

Then open **Developer PowerShell for VS 2022** from the Start menu (the normal PowerShell won't find the C++ compiler), go to the project folder and build:

```powershell
cd C:\path\to\prism-browser
cargo run -p bundle -- --release
./tools/media/package.ps1 -Bundle ./target/Prism
```

The first build downloads Chromium. Run the second command with PowerShell 7.3 or later on a fresh output folder to add the media tools from their pinned releases. Skipping that step leaves video downloads unavailable.

Start Prism with:

```powershell
.\target\Prism\prism.exe
```

The whole `target\Prism` folder is the app. The bundled `Prism.ico` is the home page triangle for Windows shortcuts. Zip the whole folder to share it.

## Build it on GitHub instead

Push this folder to a GitHub repository. The workflow in `.github/workflows/build.yml` builds Prism on GitHub's Windows machines on every push. The finished app appears under **Actions → the latest run → Artifacts → Prism-windows**.

GitHub Actions is free for public repositories, and because the builds run in public, anyone can check that the app they download was built from this code.

## Where Prism keeps your data

The local browser profile is in `%LOCALAPPDATA%\Prism` on your PC.

- `User Data`: cookies, cache and site data
- `Lists`: the blocker's filter lists
- `shell.html`: the interface, rewritten at every start

Bookmarks and settings are local. The interface's history list lasts for the session. Clearing that list does not erase site data or cookies. Downloads use your Windows Downloads folder.

## Expected network activity

The following destinations appear in Prism's code. This list cannot establish everything the running browser, operating system or a website may contact.

| Address | Why | When |
| --- | --- | --- |
| `dns.quad9.net` | Requested DNS over HTTPS provider | While browsing, if applied |
| `duckduckgo.com` | Search terms | When you submit a search |
| `easylist.to` | EasyList and EasyPrivacy filter lists | At start, if a list is over 4 days old |
| `ublockorigin.github.io` | uBlock filters, privacy and badware lists | Same |
| `malware-filter.gitlab.io` | Malware and phishing lists | Same |
| Media providers and their servers | Video metadata, scripts and media files | When you request a download |
| `snaptik.app` | Optional external website | When you explicitly open SnapTik |

Filter list requests use Chromium without its cache or stored credentials. URL checks against those lists run locally. Chromium Safe Browsing is disabled by the privacy configuration. Local lists cannot detect every phishing site or protect before they load.

Video tools run outside Chromium. They can use the system's DNS and proxy settings independently of Prism's settings and filters. Websites and content servers can see the connecting IP address. Your network can observe connection metadata. Microsoft Defender cloud protection and automatic sample submission depend on your Windows settings. Prism does not change those settings.

Building additionally contacts the dependency registries, the CEF distribution server and the release hosts listed in the packaging script.

To check this yourself, start Prism, open nothing, and watch it in Wireshark or Windows Resource Monitor.

`crates/prism/src/privacy.rs` lists every Chromium feature that is switched off. That file is the place to audit.

## Project layout

```
ui/prism.html            browser shell and Home page
ui/media.js, media.css   video button, clip editor and notifications
ui/bridge.js             connects the design to the Rust core (only active inside the app)
ui/memory.js             native view lifetimes, idle eligibility and session URL checks
ui/dock.js               layout for the live page and open menus
ui/DESIGN-HANDOFF.md     notes from the design handoff
crates/prism/            the browser: window, tabs, blocker hookup, downloads, privacy settings
crates/shield/           the blocker (adblock-rust), with tests
tools/bundle/            builds the app folder: cargo run -p bundle -- --release
```

To change the design, edit `ui/prism.html` (or rebuild it from the design project and copy it over) and build again. `bridge.js` hooks into these functions in the design: `resolve`, `info`, `content`, `load`, `stop`, `move`, `draw`, `drawNav`, `drawTabs`, `closeTab`, `setVpn`, `drawProtection` and `drawDownloads`. Keep those names when redesigning.

## Updating Chromium

Chromium gets security fixes every few weeks. To move to a newer one, change the `cef` version in `crates/prism/Cargo.toml` and `tools/bundle/Cargo.toml` to the newest version listed at https://crates.io/crates/cef, then build again.

## Tests

```powershell
node --test tests/*.test.cjs
cargo test -p shield
cargo test -p prism --lib --no-default-features --features dox
```

## License

BSD-3-Clause, the same license as Chromium and ungoogled-chromium.

The pixel font in the interface is "Minecraft" by JDGraphics (Jacob Debono), marked as free for commercial use. Check its license before you publish builds.
