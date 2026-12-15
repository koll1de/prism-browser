//! cargo run -p bundle -- [--release] [--out <dir>]
//!
//! Builds Prism and puts it in a folder together with Chromium's files, so
//! the folder can be zipped and run anywhere. Default folder: target/Prism

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let release = args.iter().any(|a| a == "--release");
    let out = args
        .iter()
        .position(|a| a == "--out")
        .and_then(|i| args.get(i + 1))
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from("target/Prism"));
    std::fs::create_dir_all(&out).expect("could not create the output folder");

    #[cfg(target_os = "windows")]
    {
        let exe = cef::build_util::win::build_bundle(&out, "prism", release)
            .expect("bundling failed");
        std::fs::write(out.join("Prism.ico"), include_bytes!("../../../ui/Prism.ico"))
            .expect("could not write the Prism shortcut icon");
        std::fs::write(out.join("benchmark-v1.txt"), "Isolated profile benchmark v1\n")
            .expect("could not write benchmark support marker");
        println!("Done. Start Prism with: {}", exe.display());
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = release;
        eprintln!("For now Prism is packaged on Windows only. Run this on Windows.");
        std::process::exit(1);
    }
}
