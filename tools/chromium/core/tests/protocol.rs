//! Exercise the real child process without contacting a website, invoking
//! media tools or sharing any state with a normal installation.
use serde_json::{Value, json};
use std::io::Write;
use std::process::{Command, Stdio};

#[test]
fn ipc_honors_navigation_cancellation_and_the_shared_media_validator() {
    let dir = std::env::temp_dir().join(format!("PrismBench-{:032x}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_prism-core"))
        .env("PRISM_BENCHMARK_PROFILE", &dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let watch = "https://www.youtube.com/watch?v=x7_04ks-Wp8";
    let post = "https://www.tiktok.com/foryou";
    let value = json!({"id":"x7_04ks-Wp8", "duration":120.5, "position":15});
    let mut input = child.stdin.take().unwrap();
    for message in [
        json!({"cmd":"sync", "cur":7, "show":true}),
        json!({"cmd":"document", "tab":7, "url":watch}),
        json!({"cmd":"probe_media", "tab":7, "id":1}),
        json!({"cmd":"probed", "tab":7, "id":1, "url":watch, "value":value}),
        json!({"cmd":"probe_media", "tab":7, "id":2}),
        json!({"cmd":"document", "tab":7, "url":post}),
        json!({"cmd":"probed", "tab":7, "id":2, "url":watch, "value":value}),
        json!({"cmd":"probe_media", "tab":7, "id":3}),
        json!({"cmd":"probed", "tab":7, "id":3, "url":post,
            "value":{"url":"https://example.invalid/", "duration":1, "position":0}}),
        json!({"cmd":"probe_media","tab":7,"id":4}),
        json!({"cmd":"probed","tab":7,"id":4,"url":post,
            "value":{"author":"user","id":"1234","duration":5,"position":1}}),
        json!({"cmd":"reserve","id":8}),
        json!({"cmd":"download_done","id":8,"ok":false}),
        json!({"cmd":"vpn","on":false}),
        json!({"cmd":"check","id":100,"url":post,"source":post,"kind":"document"}),
    ] {
        writeln!(input, "{message}").unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let replies: Vec<Value> = std::str::from_utf8(&output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 5);
    assert_eq!(replies[0]["site"], "youtube");
    assert_eq!(replies[0]["duration"], 120.5);
    assert_eq!(replies[1]["attempt"], 3);
    assert!(replies[1]["site"].is_null());
    assert_eq!(
        replies[2]["link"],
        "https://www.tiktok.com/@user/video/1234"
    );
    assert_eq!(replies[3]["evt"], "reserved");
    let path = std::path::Path::new(replies[3]["path"].as_str().unwrap());
    assert!(path.starts_with(dir.join("PrismCore").join("Downloads")));
    assert!(!path.parent().unwrap().exists());
    assert_eq!(replies[4]["paused"], true);
    std::fs::remove_dir(dir.join("PrismCore").join("Downloads")).unwrap();
    std::fs::remove_dir(dir.join("PrismCore")).unwrap();
    std::fs::remove_dir(dir).unwrap();
}
