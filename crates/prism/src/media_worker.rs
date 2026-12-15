//! Sidecar execution for a validated download plan. No PATH lookup for
//! tools, browser cookie access, user plugins, shell, or fallback to a full file.

use crate::media_plan::Plan;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const PROCESS_FAILURE: &str = "This video could not be downloaded. Try a public video.";
const PREVIEW_BYTES: u64 = 150 * 1024 * 1024;
const PREVIEW_SECONDS: u32 = 600;
const PREVIEW_LIMIT: &str = "Preview is limited to 10 minutes and 150 MiB. Try downloading the MP4.";
const PREVIEW_FAILURE: &str = "Could not prepare this preview. Try downloading the MP4.";

#[cfg(windows)]
mod process_tree {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    type Handle = *mut c_void;

    // C layout from winnt.h. Request automatic cleanup even if Prism exits
    // before its worker threads get a chance to observe the cancellation.
    #[repr(C)]
    #[derive(Default)]
    struct BasicLimits {
        process_time: i64,
        job_time: i64,
        flags: u32,
        minimum_working_set: usize,
        maximum_working_set: usize,
        process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct ExtendedLimits {
        basic: BasicLimits,
        io_counters: [u64; 6],
        memory_limits_and_peaks: [usize; 4],
    }
    const EXTENDED_LIMIT_INFORMATION: i32 = 9;
    const KILL_ON_JOB_CLOSE: u32 = 0x2000;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateJobObjectW(attributes: Handle, name: *const u16) -> Handle;
        fn SetInformationJobObject(
            job: Handle,
            class: i32,
            limits: *const ExtendedLimits,
            size: u32,
        ) -> i32;
        fn AssignProcessToJobObject(job: Handle, process: Handle) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
    }

    pub struct Tree(Handle);
    impl Tree {
        pub fn attach(child: &Child) -> Option<Self> {
            // SAFETY: unnamed, non-inheritable kernel object. The child's
            // process handle is borrowed only during assignment.
            unsafe {
                let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
                if handle.is_null() {
                    return None;
                }
                let tree = Self(handle);
                let mut limits = ExtendedLimits::default();
                limits.basic.flags = KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    handle,
                    EXTENDED_LIMIT_INFORMATION,
                    &limits,
                    std::mem::size_of::<ExtendedLimits>() as u32,
                ) == 0
                {
                    return None;
                }
                (AssignProcessToJobObject(handle, child.as_raw_handle()) != 0).then_some(tree)
            }
        }
    }
    impl Drop for Tree {
        fn drop(&mut self) {
            // SAFETY: only this job owns the handle. Include ffmpeg and the
            // JavaScript runtime when canceling a download.
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

fn run(
    command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    capture: bool,
) -> Result<Child, &'static str> {
    run_bounded(command, cancel, timeout, capture, None)
}

fn run_bounded(
    mut command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    capture: bool,
    preview_download: Option<&Path>,
) -> Result<Child, &'static str> {
    if cancel.load(Ordering::Acquire) {
        return Err("Canceled");
    }
    command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(if capture {
            Stdio::piped()
        } else {
            Stdio::null()
        });
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = command
        .spawn()
        .map_err(|_| "Could not start the video tools")?;
    #[cfg(windows)]
    let _tree = match process_tree::Tree::attach(&child) {
        Some(tree) => tree,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Could not manage the video process");
        }
    };
    let start = Instant::now();
    loop {
        let stop = if cancel.load(Ordering::Acquire) {
            Some("Canceled")
        } else if start.elapsed() > timeout {
            Some("Download timed out")
        } else if preview_download.is_some_and(preview_too_large) {
            Some(PREVIEW_LIMIT)
        } else {
            None
        };
        if let Some(reason) = stop {
            let _ = child.kill();
            let _ = child.wait();
            return Err(reason);
        }
        match child.try_wait() {
            Ok(Some(s)) if s.success() => return Ok(child),
            Ok(Some(_)) => return Err(PROCESS_FAILURE),
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("The video process stopped responding");
            }
        }
    }
}

// yt-dlp cannot enforce --max-filesize up front on lengthless responses.
// Check partial files as well as the completed MP4 in the private job folder.
fn preview_too_large(staging: &Path) -> bool {
    let Ok(files) = staging.read_dir() else {
        return true;
    };
    files.flatten().any(|f| f.metadata().is_ok_and(|m| m.len() > PREVIEW_BYTES))
}

fn bundled_tools() -> Result<PathBuf, &'static str> {
    let exe = std::env::current_exe().map_err(|_| "Prism folder unavailable")?;
    let tools = exe
        .parent()
        .ok_or("Prism folder unavailable")?
        .join("media");
    if !["yt-dlp.exe", "ffmpeg.exe", "ffprobe.exe", "deno.exe"]
        .iter()
        .all(|f| tools.join(f).is_file())
    {
        return Err("Video tools are missing from this build.");
    }
    Ok(tools)
}

fn download(
    p: &Plan,
    tools: &Path,
    staging: &Path,
    cancel: &AtomicBool,
    for_preview: bool,
) -> Result<PathBuf, &'static str> {
    let mut cmd = Command::new(tools.join("yt-dlp.exe"));
    let mut js = std::ffi::OsString::from("deno:");
    js.push(tools.join("deno.exe"));
    cmd.current_dir(staging)
        .env("DENO_NO_UPDATE_CHECK", "1")
        .env("DENO_NO_PKG_JSON", "1")
        .args(p.args())
        .arg("--js-runtimes")
        .arg(js)
        .arg("--ffmpeg-location")
        .arg(tools);
    let timeout = if for_preview {
        // Unknown metadata is allowed here. Verify the actual MP4 below.
        cmd.arg("--max-filesize")
            .arg(PREVIEW_BYTES.to_string())
            .arg("--match-filter")
            .arg(format!("duration <=? {PREVIEW_SECONDS}"));
        Duration::from_secs(90)
    } else {
        Duration::from_secs(2 * 60 * 60)
    };
    cmd.arg("--").arg(&p.url);
    let download = run_bounded(cmd, cancel, timeout, false, for_preview.then_some(staging));
    if p.range.is_some() && matches!(download, Err(PROCESS_FAILURE)) {
        return Err("Clip unavailable. This video may not support direct downloads.");
    }
    download?;
    let file = staging.join("video.mp4");
    if !file
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && m.len() > 0)
    {
        return Err("No MP4 file was produced.");
    }
    Ok(file)
}

fn duration(
    tools: &Path,
    staging: &Path,
    cancel: &AtomicBool,
    demuxer: &str,
    filename: &str,
) -> Result<f64, &'static str> {
    let mut inspect = Command::new(tools.join("ffprobe.exe"));
    inspect.current_dir(staging).args([
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        demuxer,
        "-show_entries",
        "format=duration",
        "-of",
        "default=nw=1:nk=1",
        filename,
    ]);
    let err = "Could not verify the clip duration.";
    let mut output = run(inspect, cancel, Duration::from_secs(20), true)
        .map_err(|why| if why == PROCESS_FAILURE { err } else { why })?;
    let mut text = String::new();
    output
        .stdout
        .take()
        .ok_or(err)?
        .take(100)
        .read_to_string(&mut text)
        .map_err(|_| err)?;
    let duration = text.trim().parse::<f64>().map_err(|_| err)?;
    if !duration.is_finite() || duration <= 0.0 {
        return Err(err);
    }
    Ok(duration)
}

pub fn fetch(p: &Plan, staging: &Path, cancel: &AtomicBool) -> Result<PathBuf, &'static str> {
    let tools = bundled_tools()?;
    let file = download(p, &tools, staging, cancel, false)?;
    // Ask only for a single duration. Never publish an unexpectedly long clip.
    let duration = duration(&tools, staging, cancel, "mov", "video.mp4")?;
    if let Some((a, b)) = p.range {
        if (duration - (b - a) as f64).abs() > 1.0 {
            return Err("Clip length did not match the selection. Nothing was saved.");
        }
    }
    Ok(file)
}

const MP4_FAILURE: &str = "Could not make a Windows-compatible MP4. Try saving the original.";

struct Mp4Info {
    h264: bool,
    hdr: bool,
    aac: Option<bool>,
    seconds: f64,
}

impl Mp4Info {
    fn compatible(&self) -> bool {
        self.h264 && self.aac.unwrap_or(true)
    }
}

fn inspect_mp4(
    tools: &Path,
    staging: &Path,
    name: &str,
    cancel: &AtomicBool,
) -> Result<Mp4Info, &'static str> {
    if !staging.join(name).symlink_metadata().is_ok_and(|m| m.is_file() && m.len() > 0) {
        return Err(MP4_FAILURE);
    }
    // Restrict each probe to one track and a few short values. Never read
    // tags, URLs or the unbounded list of packets into the browser process.
    let probe = |track: &str, fields: &str| -> Result<String, &'static str> {
        let mut cmd = Command::new(tools.join("ffprobe.exe"));
        cmd.current_dir(staging)
            .args(["-v", "error", "-protocol_whitelist", "file", "-f", "mov"])
            .args(["-select_streams", track, "-show_entries", fields])
            .args(["-of", "default=nw=1", name]);
        let mut result = run(cmd, cancel, Duration::from_secs(20), true)
            .map_err(|why| if why == PROCESS_FAILURE { MP4_FAILURE } else { why })?;
        let mut text = String::new();
        result.stdout.take().ok_or(MP4_FAILURE)?.take(2048)
            .read_to_string(&mut text).map_err(|_| MP4_FAILURE)?;
        Ok(text)
    };
    let video = probe("V:0", "stream=codec_name,profile,pix_fmt,color_transfer:format=duration")?;
    let audio = probe("a:0", "stream=codec_name,profile,channels,sample_rate")?;
    let field = |key| video.lines().find_map(|line| line.strip_prefix(key));
    let seconds = field("duration=").and_then(|s| s.parse::<f64>().ok())
        .filter(|s| s.is_finite() && *s > 0.0).ok_or(MP4_FAILURE)?;
    let hdr = matches!(field("color_transfer="), Some("smpte2084" | "arib-std-b67"));
    let h264 = field("codec_name=").ok_or(MP4_FAILURE)? == "h264" && !hdr
        && matches!(field("pix_fmt="), Some("yuv420p" | "yuvj420p"))
        && matches!(field("profile="), Some("Constrained Baseline" | "Baseline" | "Main" | "High"));
    let aac = (!audio.trim().is_empty()).then(|| {
        audio.lines().any(|s| s == "codec_name=aac")
            && audio.lines().any(|s| s == "profile=LC")
            && audio.lines().any(|s| matches!(s, "channels=1" | "channels=2"))
            && audio.lines().any(|s| matches!(s, "sample_rate=44100" | "sample_rate=48000"))
    });
    Ok(Mp4Info { h264, hdr, aac, seconds })
}

/// Run only on a private TikTok save job. The caller owns the staging
/// directory and publishes the returned file through the normal scan.
/// A separate preview or the user's existing downloads are never modified.
pub fn windows_mp4(staging: &Path, cancel: &AtomicBool) -> Result<PathBuf, &'static str> {
    make_windows_mp4(&bundled_tools()?, staging, cancel)
}

fn make_windows_mp4(
    tools: &Path, staging: &Path, cancel: &AtomicBool,
) -> Result<PathBuf, &'static str> {
    const OUTPUT: &str = "video.windows.mp4";
    let source = inspect_mp4(tools, staging, "video.mp4", cancel)?;
    if source.compatible() {
        return Ok(staging.join("video.mp4"));
    }
    let mut cmd = Command::new(tools.join("ffmpeg.exe"));
    cmd.current_dir(staging)
        .args(["-nostdin", "-v", "error", "-n", "-threads", "3", "-filter_threads", "2"])
        .args(["-protocol_whitelist", "file", "-f", "mov", "-i", "video.mp4"])
        .args(["-map", "0:V:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"]);
    if source.h264 {
        cmd.args(["-c:v", "copy"]);
    } else {
        // Keep source timestamps, including 60/120 fps and variable frame
        // rates. 4:2:0 needs even dimensions. Pad at most one row or column.
        let mut filters = String::from("pad=ceil(iw/2)*2:ceil(ih/2)*2");
        if source.hdr {
            filters.push_str(",zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv");
            cmd.args(["-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709"]);
        }
        cmd.args(["-vf", &filters, "-fps_mode:v", "passthrough", "-pix_fmt", "yuv420p"])
            .args(["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-threads:v", "3"]);
    }
    match source.aac {
        Some(true) => { cmd.args(["-c:a", "copy"]); }
        Some(false) => { cmd.args(["-c:a", "aac", "-profile:a", "aac_low", "-ac", "2", "-ar", "48000", "-b:a", "192k"]); }
        None => { cmd.arg("-an"); }
    }
    cmd.args(["-movflags", "+faststart", "-f", "mp4", OUTPUT]);
    run(cmd, cancel, Duration::from_secs(3600), false)
        .map_err(|why| if why == PROCESS_FAILURE { MP4_FAILURE } else { why })?;
    let result = inspect_mp4(tools, staging, OUTPUT, cancel)?;
    if !result.compatible() || result.aac.is_some() != source.aac.is_some()
        || (result.seconds - source.seconds).abs() > 0.25
    {
        return Err(MP4_FAILURE);
    }
    Ok(staging.join(OUTPUT))
}

/// Only public, complete TikTok posts qualify. The shell can reuse the staged
/// original for a normal scanned download. It plays only the converted WebM.
pub fn preview(p: &Plan, staging: &Path, cancel: &AtomicBool) -> Result<PathBuf, &'static str> {
    if p.range.is_some()
        || !crate::media_plan::tiktok_post(&p.url, None, None).is_some_and(|post| post.name == p.name)
    {
        return Err("Select a public TikTok video to preview.");
    }
    if cancel.load(Ordering::Acquire) {
        return Err("Canceled");
    }
    let tools = bundled_tools()?;
    download(p, &tools, staging, cancel, true)?;
    transcode_preview(&tools, staging, cancel)
}

fn check_preview_file(file: &Path) -> Result<(), &'static str> {
    let meta = file.symlink_metadata().map_err(|_| PREVIEW_FAILURE)?;
    if !meta.is_file() || meta.len() == 0 {
        return Err(PREVIEW_FAILURE);
    }
    if meta.len() > PREVIEW_BYTES {
        return Err(PREVIEW_LIMIT);
    }
    Ok(())
}

pub(crate) fn transcode_preview(tools: &Path, staging: &Path, cancel: &AtomicBool) -> Result<PathBuf, &'static str> {
    check_preview_file(&staging.join("video.mp4"))?;
    let source = duration(tools, staging, cancel, "mov", "video.mp4")?;
    if source > f64::from(PREVIEW_SECONDS) {
        return Err(PREVIEW_LIMIT);
    }
    let mut cmd = Command::new(tools.join("ffmpeg.exe"));
    cmd.current_dir(staging)
        .args(["-nostdin", "-v", "error", "-n", "-threads", "2", "-filter_threads", "1"])
        .args(["-protocol_whitelist", "file", "-f", "mov", "-i", "video.mp4"])
        .args(["-map", "0:v:0", "-map", "0:a:0?", "-sn", "-dn", "-map_metadata", "-1", "-map_chapters", "-1"])
        .args(["-vf", "scale=w='min(iw,540)':h='min(ih,960)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1"])
        .args(["-fpsmax", "30", "-pix_fmt", "yuv420p", "-c:v", "libvpx-vp9"])
        .args(["-deadline", "realtime", "-cpu-used", "6", "-threads", "2", "-row-mt", "1", "-b:v", "0", "-crf", "38"])
        .args(["-c:a", "libopus", "-ac", "2", "-b:a", "96k"])
        .arg("-t").arg(PREVIEW_SECONDS.to_string())
        .arg("-fs").arg(PREVIEW_BYTES.to_string())
        .args(["-f", "webm", "video.webm"]);
    run(cmd, cancel, Duration::from_secs(180), false)
        .map_err(|why| if why == PROCESS_FAILURE { PREVIEW_FAILURE } else { why })?;
    let file = staging.join("video.webm");
    check_preview_file(&file)?;
    // FFmpeg can exit successfully after reaching a size limit.
    let result = duration(tools, staging, cancel, "matroska", "video.webm")?;
    if (source - result).abs() > 1.0 {
        return Err(PREVIEW_FAILURE);
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_accepts_only_canonical_whole_tiktok_posts() {
        let cancel = AtomicBool::new(true);
        let try_preview = |p: &Plan| preview(p, Path::new("."), &cancel).unwrap_err();
        let mut post = crate::media_plan::tiktok_post(
            "https://www.tiktok.com/@artist/video/1234", None, None,
        ).unwrap();
        assert_eq!(try_preview(&post), "Canceled");
        let invalid = "Select a public TikTok video to preview.";
        post.range = Some((0, 5));
        assert_eq!(try_preview(&post), invalid);
        post.range = None;
        post.url.push_str("?tracking=1");
        assert_eq!(try_preview(&post), invalid);
        let youtube = crate::media_plan::plan(
            "https://www.youtube.com/watch?v=Ab_-1234567", 5.0, Some(0), Some(5),
        ).unwrap();
        assert_eq!(try_preview(&youtube), invalid);
    }

    #[test]
    #[ignore = "set PRISM_TEST_MEDIA_DIR to the absolute path of a bundled media directory"]
    fn bundled_tools_make_a_local_preview_and_preserve_the_mp4() {
        let tools = PathBuf::from(std::env::var_os("PRISM_TEST_MEDIA_DIR").unwrap());
        assert!(tools.is_absolute());
        let cancel = AtomicBool::new(false);
        let dir = std::env::temp_dir().join(format!("prism-preview-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let mp4 = dir.join("video.mp4");
        for (src, audio, expected) in [
            ("testsrc2=size=720x1280:rate=60:duration=1", true, "vp9,540,960,30/1"),
            ("testsrc2=size=320x180:rate=24:duration=1", false, "vp9,320,180,24/1"),
        ] {
            let mut generate = Command::new(tools.join("ffmpeg.exe"));
            generate.current_dir(&dir).args(["-n", "-f", "lavfi", "-i", src]);
            if audio {
                generate.args(["-f", "lavfi", "-i", "sine=frequency=400:duration=1"]);
            }
            generate.args(["-c:v", "libx264", "-threads", "2", "-preset", "ultrafast", "-c:a", "aac", "video.mp4"]);
            run(generate, &cancel, Duration::from_secs(30), false).unwrap();
            let original = std::fs::read(&mp4).unwrap();
            let webm = transcode_preview(&tools, &dir, &cancel).unwrap();
            assert_eq!(webm, dir.join("video.webm"));
            assert_eq!(std::fs::read(&mp4).unwrap(), original);
            let mut inspect = Command::new(tools.join("ffprobe.exe"));
            inspect.current_dir(&dir).args([
                "-v", "error", "-protocol_whitelist", "file", "-f", "matroska",
                "-show_entries", "stream=codec_name,width,height,r_frame_rate",
                "-of", "csv=p=0", "video.webm",
            ]);
            let mut probe = run(inspect, &cancel, Duration::from_secs(20), true).unwrap();
            let mut details = String::new();
            probe.stdout.take().unwrap().read_to_string(&mut details).unwrap();
            assert_eq!(details.lines().next(), Some(expected));
            assert_eq!(details.contains("opus"), audio);
            std::fs::remove_file(webm).unwrap();
            std::fs::remove_file(&mp4).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
    }

    #[test]
    #[ignore = "set PRISM_TEST_MEDIA_DIR to the absolute path of a bundled media directory"]
    fn windows_mp4_preserves_compatible_tracks_and_timing() {
        let tools = PathBuf::from(std::env::var_os("PRISM_TEST_MEDIA_DIR").unwrap());
        assert!(tools.is_absolute());
        let dir = std::env::temp_dir().join(format!("prism-windows-test-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let original = dir.join("video.mp4");
        let cancel = AtomicBool::new(false);
        let run_tool = |cmd, capture| run(cmd, &cancel, Duration::from_secs(30), capture).unwrap();
        // Packet hashes verify that an already compatible track survives
        // bit-for-bit when the *other* track has to be converted.
        let stream = |file: &Path, track: &str| {
            let mut cmd = Command::new(tools.join("ffmpeg.exe"));
            cmd.args(["-nostdin", "-v", "error", "-f", "mov", "-i"]).arg(file)
                .args(["-map", track, "-c", "copy", "-f", "hash", "-"]);
            let mut text = String::new();
            run_tool(cmd, true).stdout.take().unwrap().read_to_string(&mut text).unwrap();
            assert!(text.starts_with("SHA256="));
            text
        };
        for (hevc, audio, rate) in [
            (true, "aac", 60), (false, "libopus", 120), (true, "", 120), (false, "aac", 60),
        ] {
            let mut cmd = Command::new(tools.join("ffmpeg.exe"));
            cmd.current_dir(&dir).args(["-n", "-f", "lavfi", "-i"])
                .arg(format!("testsrc2=size=128x224:rate={rate}:duration=1"));
            if !audio.is_empty() {
                cmd.args(["-f", "lavfi", "-i", "sine=frequency=400:sample_rate=48000:duration=1", "-c:a", audio]);
            }
            if hevc {
                cmd.args(["-c:v", "libx265", "-x265-params", "pools=none:frame-threads=2", "-pix_fmt", "yuv420p10le"]);
                if audio == "aac" {
                    cmd.args(["-color_trc", "smpte2084", "-color_primaries", "bt2020", "-colorspace", "bt2020nc"]);
                }
            } else {
                cmd.args(["-c:v", "libx264"]);
            }
            cmd.args(["-threads", "2", "-preset", "ultrafast", "video.mp4"]);
            run_tool(cmd, false);
            let bytes = std::fs::read(&original).unwrap();
            let output = make_windows_mp4(&tools, &dir, &cancel).unwrap();
            assert_eq!(std::fs::read(&original).unwrap(), bytes);
            assert_eq!(output == original, !hevc && audio == "aac");
            let info = inspect_mp4(&tools, &dir, output.file_name().unwrap().to_str().unwrap(), &cancel).unwrap();
            assert!(info.compatible());
            assert_eq!(info.aac.is_some(), !audio.is_empty());
            let mut inspect = Command::new(tools.join("ffprobe.exe"));
            inspect.args(["-v", "error", "-select_streams", "V:0", "-count_frames",
                "-show_entries", "stream=width,height,r_frame_rate,nb_read_frames", "-of", "csv=p=0"]).arg(&output);
            let mut text = String::new();
            run_tool(inspect, true).stdout.take().unwrap().read_to_string(&mut text).unwrap();
            assert_eq!(text.trim(), format!("128,224,{rate}/1,{rate}"));
            if audio == "aac" {
                assert_eq!(stream(&original, "0:a:0"), stream(&output, "0:a:0"));
            }
            if !hevc {
                assert_eq!(stream(&original, "0:v:0"), stream(&output, "0:v:0"));
            }
            if output != original {
                assert!(make_windows_mp4(&tools, &dir, &cancel).is_err());
                std::fs::remove_file(output).unwrap();
            }
            std::fs::remove_file(&original).unwrap();
        }
        std::fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn cancellation_prevents_spawn() {
        let c = AtomicBool::new(true);
        assert_eq!(
            run(Command::new("not-a-tool"), &c, Duration::ZERO, false).unwrap_err(),
            "Canceled"
        );
    }
    #[test]
    fn executes_a_local_test_child_without_a_shell() {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "media_worker::tests::cancellation_prevents_spawn",
        ]);
        let child = run(cmd, &AtomicBool::new(false), Duration::from_secs(10), true);
        assert!(child.is_ok());
    }
}
