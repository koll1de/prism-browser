//! Strict provider and range checks. No shell is involved, and no path,
//! command, playlist, private token or arbitrary URL can come from web content.

pub fn site(url: &str) -> Option<&'static str> {
    let host = url
        .strip_prefix("https://")?
        .split(['/', '?', '#'])
        .next()?;
    match host {
        "www.youtube.com" | "youtube.com" | "m.youtube.com" => Some("youtube"),
        "www.tiktok.com" | "tiktok.com" | "m.tiktok.com" => Some("tiktok"),
        _ => None,
    }
}

#[derive(Clone, Debug)]
pub struct Plan {
    pub url: String,
    pub name: String,
    pub range: Option<(u32, u32)>,
}

pub fn plan(url: &str, duration: f64, start: Option<u32>, end: Option<u32>) -> Option<Plan> {
    if !duration.is_finite() || !(0.0 < duration && duration <= u32::MAX as f64) {
        return None;
    }
    if let Some(id) = url.strip_prefix("https://www.youtube.com/watch?v=") {
        if id.len() != 11
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))
        {
            return None;
        }
        let (start, end) = (start?, end?);
        if start >= end || end > duration.ceil() as u32 {
            return None;
        }
        let full = start == 0 && end == duration.ceil() as u32;
        Some(Plan {
            url: url.into(),
            name: format!("YouTube-{id}-{start}s-{end}s.mp4"),
            range: (!full).then_some((start, end)),
        })
    } else {
        tiktok_post(url, start, end)
    }
}

// A public TikTok permalink is sufficient even when playback failed before
// metadata loaded. Only complete posts are supported, never clip ranges.
pub fn tiktok_post(url: &str, start: Option<u32>, end: Option<u32>) -> Option<Plan> {
    let (author, id) = url
        .strip_prefix("https://www.tiktok.com/@")?
        .split_once("/video/")?;
    if start.is_some()
        || end.is_some()
        || !(1..=24).contains(&author.len())
        || !author
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.".contains(&c))
        || !(1..=20).contains(&id.len())
        || id.starts_with('0')
        || !id.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    Some(Plan {
        url: url.into(),
        name: format!("TikTok-{id}.mp4"),
        range: None,
    })
}

impl Plan {
    pub fn args(&self) -> Vec<String> {
        // A segmented playlist with distant keyframes can yield the right
        // duration at the wrong offset. Require direct streams for cuts.
        let format = if self.range.is_some() {
            "bv[ext=mp4][protocol=https]+ba[ext=m4a][protocol=https]/b[ext=mp4][protocol=https]"
        } else {
            "bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]"
        };
        let mut args: Vec<String> = [
            "--ignore-config",
            "--no-plugin-dirs",
            "--no-cache-dir",
            "--no-update",
            "--no-remote-components",
            "--no-js-runtimes",
            "--no-playlist",
            "--no-overwrites",
            "--no-write-info-json",
            "--no-write-thumbnail",
            "--quiet",
            "--no-warnings",
            "--socket-timeout",
            "20",
            "--retries",
            "2",
            "--fragment-retries",
            "2",
            "--abort-on-unavailable-fragments",
            "--format",
            format,
            "--merge-output-format",
            "mp4",
            "--remux-video",
            "mp4",
            "--output",
            "video.%(ext)s",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        if let Some((start, end)) = self.range {
            // Request a bounded section directly. Never retry by downloading
            // the entire source if the server doesn't support this operation.
            args.extend([
                "--download-sections".into(),
                format!("*{start}-{end}"),
                "--force-keyframes-at-cuts".into(),
            ]);
        }
        args
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const YT: &str = "https://www.youtube.com/watch?v=Ab_-1234567";
    const TT: &str = "https://www.tiktok.com/@a_23/video/7451234567890123456";

    #[test]
    fn one_minute_out_of_four_hours() {
        let p = plan(YT, 14400.0, Some(5400), Some(5460)).unwrap();
        assert_eq!(p.range, Some((5400, 5460)));
        assert!(
            p.args()
                .windows(2)
                .any(|x| x == ["--download-sections", "*5400-5460"])
        );
        assert!(p.args().iter().any(|a| a == "--force-keyframes-at-cuts"));
        let args = p.args();
        let format = &args[args.iter().position(|a| a == "--format").unwrap() + 1];
        assert!(
            format
                .split(['/', '+'])
                .all(|f| f.contains("[protocol=https]"))
        );
        assert_eq!(p.name, "YouTube-Ab_-1234567-5400s-5460s.mp4");
        assert_eq!(p.url, YT);
    }

    #[test]
    fn full_video_only_when_explicit_or_tiktok() {
        assert_eq!(plan(YT, 70.7, Some(0), Some(71)).unwrap().range, None);
        assert!(plan(YT, 70.0, None, None).is_none());
        let p = plan(TT, 12.0, None, None).unwrap();
        assert_eq!(p.range, None);
        assert!(!p.args().iter().any(|s| s.contains("cookie")));
        assert!(plan(TT, 12.0, Some(0), Some(12)).is_none());
    }

    #[test]
    fn failed_player_can_only_save_a_complete_canonical_tiktok_post() {
        let p = tiktok_post(TT, None, None).unwrap();
        assert_eq!(p.url, TT);
        assert_eq!(p.range, None);
        assert!(plan(TT, 0.0, None, None).is_none());
        assert!(tiktok_post(YT, None, None).is_none());
        assert!(tiktok_post(TT, Some(0), None).is_none());
        assert!(tiktok_post(TT, None, Some(1)).is_none());
        assert!(tiktok_post(&format!("{TT}?si=tracking"), None, None).is_none());
    }

    #[test]
    fn invalid_ranges() {
        for (start, end) in [(0, 0), (1, 1), (50, 1), (50, 61), (0, u32::MAX)] {
            assert!(plan(YT, 60.0, Some(start), Some(end)).is_none());
        }
        for d in [f64::NAN, f64::INFINITY, -1.0, 0.0] {
            assert!(plan(YT, d, Some(0), Some(30)).is_none());
        }
    }

    #[test]
    fn accept_only_a_canonical_public_link() {
        for url in [
            "https://www.tiktok.com/@e/video/-o",
            "https://www.tiktok.com/@abc/video/12?x=y",
            "https://www.youtube.com/watch?v=Ab_-1234567&list=1",
            "file:///video",
            "--help",
            "https://www.youtube.com/watch?v=Ab_-123456/",
        ] {
            assert!(plan(url, 10.0, Some(1), Some(2)).is_none());
            assert!(plan(url, 10.0, None, None).is_none());
        }
        for url in [
            "https://www.youtube.com.evil.test/",
            "http://www.tiktok.com/",
            "https://www.tiktok.com@evil.test/",
            "https://youtu.be/",
            "https://m.youtube.com:80/",
        ] {
            assert!(site(url).is_none());
        }
        assert_eq!(site(YT), Some("youtube"));
        assert_eq!(site(TT), Some("tiktok"));
    }
}
