# In-page video on Windows

The ordinary **Build** workflow packages the stock Chromium Embedded Framework (CEF). Its Windows job reports how quickly the first frame appears for two partial streams. The report is diagnostic, so a failed check leaves the ordinary package available.

**Native streaming (Windows)** builds CEF with H.264 and AAC support for the site's own video player. The browser can start decoding compatible media as it arrives. This path does not invoke yt-dlp, transcode a post or send the URL to another service. The manual preview and download buttons remain independent. Other formats, including HEVC, may still fail.

## Run on a dedicated remote machine

1. Use a disposable Windows x64 GitHub Actions runner with a unique label and a desktop session suitable for a browser test. Give it at least 150 GiB free on one writable NTFS volume, 16 GB of RAM and ample CPU. A disk with 300 GB or more allows extra headroom. Dispose of the machine after the job. The checkout and intermediates are large and remain on the runner.
2. Provide Git, PowerShell 7.3 or later, Visual Studio 2022 17.13.4 or newer with C++ and ATL/MFC, Windows SDK 10.0.28000.2270 and the x64 Debugging Tools. The workflow checks the toolchain and disk before downloading Chromium. It selects Python 3.11 and stable Rust. The job timeout is 355 minutes. A slow machine can exceed it.
3. Set the repository Actions variable `PRISM_CEF_RUNNER` to that runner's unique label. Standard GitHub Windows runners have too little disk. Confirm the price before scheduling a metered runner. For a public project, keep any self-hosted builder in a separate private testing repository isolated from pull requests and sensitive networks.
4. Decide how to handle the result **before** starting. A private repository keeps a passing package for one day. A public repository only reports test results by default. Set `PRISM_NATIVE_PUBLIC_ARTIFACT=true` only if you intend to distribute the build publicly and have verified the codec and distribution rights. See [Chromium's codec guidance](https://www.chromium.org/audio-video/).
5. To run the workflow from a separate branch, push a new tag matching `prism-native-*` at the reviewed commit. When the workflow exists on the default branch, GitHub's **Run workflow** control also allows branch selection. Ordinary branch pushes cannot start this large build.

The script checks both Rust CEF bindings against the lockfile. It resolves the release revision on upstream branch 8127 and verifies Chromium 158.0.8127.108 before building. It links Prism to that exact release with the Windows sandbox enabled. Refresh the pins together when upgrading CEF. See [CEF build requirements](https://github.com/chromiumembedded/cef/blob/master/docs/branches_and_building.md) and [GitHub runner specifications](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).

## Read the results

The test starts a clean Prism profile and serves two synthetic videos from loopback. It sends only the first half of each file, holds the connection open and counts video frame callbacks with advancing media timestamps. The Actions summary reports startup time, observed frames and decoded audio bytes. WebM with VP9 and Opus is the control. The native job also requires the MP4 sample to play with H.264 and decoded AAC audio. A missing audio counter fails that check.

This tests progressive decoding. It does not measure internet latency or verify a live TikTok feed. After a successful build, check that multiple public posts start and stop as you scroll, that sound works after unmuting and that no preview panel or download appears unless requested.
