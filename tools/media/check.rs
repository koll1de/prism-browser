//! Standalone smoke test for the packaged Windows yt-dlp. No site requests.
//! Compile with rustc --edition 2024 tools/media/check.rs -o check.exe
//! and run check.exe <media directory>.

#[path = "../../crates/prism/src/media_plan.rs"]
mod media_plan;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const FIXTURE: &str = r#"{
    "id":"Ab_-1234567", "title":"Test", "duration":14400,
    "extractor":"generic","extractor_key":"Generic","webpage_url":"https://example.invalid/fixture",
    "formats":[
        {"format_id":"segmented","url":"https://example.invalid/index.m3u8","protocol":"m3u8_native","vcodec":"h264","acodec":"aac","ext":"mp4","height":2160},
        {"format_id":"direct","url":"https://example.invalid/source.mp4","protocol":"https","vcodec":"h264","acodec":"aac","ext":"mp4","height":720}
    ]
}"#;

fn simulate(dir: &Path, plan: &media_plan::Plan, fixture: &str, print: &str) -> String {
    let mut child = Command::new(dir.join("yt-dlp.exe"))
        .args(plan.args())
        .arg("--ffmpeg-location")
        .arg(dir)
        .args(["--simulate", "--load-info-json", "-", "--print", print])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(fixture.as_bytes())
        .unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    String::from_utf8(result.stdout).unwrap().trim().to_owned()
}

fn main() {
    let dir = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .expect("Media directory required"),
    );
    let url = "https://www.youtube.com/watch?v=Ab_-1234567";
    assert_eq!(media_plan::site(url), Some("youtube"));
    let plan = media_plan::plan(url, 14400.0, Some(5400), Some(5460)).unwrap();
    assert_eq!(plan.name, "YouTube-Ab_-1234567-5400s-5460s.mp4");
    assert_eq!(plan.url, url);
    let output = simulate(
        &dir,
        &plan,
        FIXTURE,
        "%(format_id)s %(section_start)s %(section_end)s",
    );
    assert_eq!(output, "direct 5400 5460");
    println!("Bundled yt-dlp selected the direct stream from 01:30:00 to 01:31:00.");

    // Failed players supply a verified post link with no playback duration.
    let post = media_plan::tiktok_post(
        "https://www.tiktok.com/@demo/video/7545678912345678901",
        None,
        None,
    )
    .unwrap();
    let single = r#"{
        "id":"7545678912345678901", "title":"Test", "duration":23,
        "extractor":"TikTok","extractor_key":"TikTok","webpage_url":"https://example.invalid/post",
        "formats":[{"format_id":"original","url":"https://example.invalid/original.mp4","protocol":"https","vcodec":"h264","acodec":"aac","ext":"mp4","height":1280}]
    }"#;
    let output = simulate(&dir, &post, single, "%(format_id)s %(ext)s %(duration)s");
    assert_eq!(output, "original mp4 23");
    println!("Bundled yt-dlp selected the complete MP4 from the TikTok fixture.");
}
