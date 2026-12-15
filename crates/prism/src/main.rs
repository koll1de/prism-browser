// Unsandboxed entry point. The normal Windows build uses prism.dll started by
// CEF's bootstrap.exe instead (see lib.rs and tools/bundle).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(all(target_os = "windows", feature = "sandbox"))]
    {
        eprintln!("The sandboxed build starts from prism.exe made by: cargo run -p bundle");
        std::process::exit(1);
    }
    #[cfg(not(all(target_os = "windows", feature = "sandbox")))]
    {
        prism::load_cef();
        let args = cef::args::Args::new();
        let Some(cmd_line) = args.as_cmd_line() else {
            std::process::exit(1);
        };
        std::process::exit(prism::run(args.as_main_args(), &cmd_line, std::ptr::null_mut()));
    }
}
