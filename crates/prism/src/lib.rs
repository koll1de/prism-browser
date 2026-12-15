//! Prism: a private browser on Chromium (CEF) with a Rust core.
//!
//! Layout of the code:
//! - `app`       CEF start-up, privacy switches and settings
//! - `ui`        the window, the interface page and the tab views
//! - `tabs`      what each web page is allowed to do (blocking, popups, keys)
//! - `downloads` saving files and scanning them before they can be opened
//! - `scan`      the virus scan itself (Microsoft Defender on Windows)
//! - `paths`     where Prism keeps its profile on disk

pub mod app;
pub mod downloads;
mod media;
mod media_plan;
mod media_probe;
mod media_worker;
pub mod paths;
pub mod privacy;
pub mod scan;
pub mod tabs;
pub mod ui;

use cef::*;

/// Tell CEF which API version these bindings were made for. This must be the
/// very first CEF call in every process, before even reading the command line.
pub fn load_cef() {
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    // If Prism's own code ever crashes, write the reason to
    // %LOCALAPPDATA%\Prism\crash.txt so it can be fixed. It holds only the
    // error message and code location, never pages or addresses you visited.
    std::panic::set_hook(Box::new(|info| {
        let text = format!("Prism crashed: {info}\n");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(paths::root().join("crash.txt"))
            .and_then(|mut f| std::io::Write::write_all(&mut f, text.as_bytes()));
    }));
}

/// Start Prism. Child processes (renderers, GPU, network) return right away.
/// Call `load_cef` before this.
pub fn run(main_args: &MainArgs, cmd_line: &CommandLine, sandbox_info: *mut u8) -> i32 {
    let is_browser_process = cmd_line.has_switch(Some(&CefString::from("type"))) != 1;
    let mut app = app::PrismApp::new();

    let code = execute_process(Some(main_args), Some(&mut app), sandbox_info);
    if !is_browser_process {
        return code;
    }

    let profile = paths::profile_dir();
    // Debug logging is off unless a file named "debug-log" exists in
    // %LOCALAPPDATA%\Prism. Then Chromium writes warnings and errors to debug.log.
    let debug = paths::root().join("debug-log").exists();
    let settings = Settings {
        no_sandbox: (!cfg!(feature = "sandbox")) as _,
        root_cache_path: CefString::from(paths::as_str(&profile).as_str()),
        cache_path: CefString::from(paths::as_str(&profile.join("Default")).as_str()),
        persist_session_cookies: 1,
        // No log file normally: nothing about your browsing is written to disk.
        log_severity: if debug { LogSeverity::WARNING } else { LogSeverity::DISABLE },
        log_file: if debug {
            CefString::from(paths::as_str(&paths::root().join("debug.log")).as_str())
        } else {
            CefString::default()
        },
        locale: CefString::from("en-US"),
        background_color: 0xff00_0000,
        ..Default::default()
    };

    if initialize(Some(main_args), Some(&settings), Some(&mut app), sandbox_info) != 1 {
        return 1;
    }
    run_message_loop();
    shutdown();
    0
}

/// Entry point used by CEF's bootstrap.exe for the sandboxed Windows build.
#[cfg(all(target_os = "windows", feature = "sandbox"))]
#[unsafe(no_mangle)]
unsafe extern "C" fn RunWinMain(
    instance: sys::HINSTANCE,
    _command_line: *const u8,
    _command_show: i32,
    sandbox_info: *mut u8,
) -> i32 {
    load_cef();
    let main_args = MainArgs { instance };
    let args = args::Args::from(main_args);
    let Some(cmd_line) = args.as_cmd_line() else {
        return 1;
    };
    run(args.as_main_args(), &cmd_line, sandbox_info)
}
