use std::path::Path;

#[allow(dead_code)]
#[path = "../../../crates/prism/build.rs"]
mod shell;

fn main() {
    // This is a separate binary, not a feature flag that could disable the
    // original CEF browser when building the entire workspace.
    println!("cargo::rustc-check-cfg=cfg(prism_core)");
    println!("cargo::rustc-cfg=prism_core");
    shell::write_shell(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../ui"));
}
