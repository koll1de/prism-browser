//! Embed the interface, native layout rules and scripts in the app.

use std::{env, fs, path::PathBuf};

const NATIVE_CSS: &str = r#"
<style id="prism-native">
/* Drag the window by the empty parts of the top bar and sidebar. */
.native .strip, .native .bar, .native #sidebar { -webkit-app-region: drag }
.native button, .native input, .native form, .native .tab, .native #tabs,
.native .pop, .native .menu, .native dialog, .native a { -webkit-app-region: no-drag }
.native .nativeHole { position: absolute; inset: 0; background: #000 }
.native .tab.deferred .tabName { opacity: .68 }
.native .tab.deferred .gem { filter: grayscale(1); opacity: .65 }
.native #memoryP select {
  color: var(--ink); background: #242529; font: inherit; border: 1px solid var(--line);
  border-radius: 8px; padding: 7px; color-scheme: dark; -webkit-app-region: no-drag
}
.native #memoryP .switchRow { flex-wrap: wrap }
.native #memorySummary { margin-top: 16px }
</style>
"#;

fn main() {
    println!("cargo::rustc-check-cfg=cfg(prism_core)");
    let root = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../ui");
    write_shell(root);
}

pub fn write_shell(root: PathBuf) {
    let html_path = root.join("prism.html");
    println!("cargo::rerun-if-changed={}", html_path.display());

    let html = fs::read_to_string(&html_path).expect("ui/prism.html is missing");
    let head_end = html.find("</head>").expect("ui/prism.html has no </head>");
    let body_end = html.rfind("</body>").expect("ui/prism.html has no </body>");

    let mut shell = String::with_capacity(html.len() + 65536);
    shell.push_str(&html[..head_end]);
    shell.push_str(NATIVE_CSS);
    let media_css = root.join("media.css");
    println!("cargo::rerun-if-changed={}", media_css.display());
    shell.push_str("<style>\n");
    shell.push_str(&fs::read_to_string(media_css).expect("ui/media.css is missing"));
    shell.push_str("\n</style>\n");
    shell.push_str(&html[head_end..body_end]);
    for file in ["memory.js", "dock.js", "media.js", "bridge.js"] {
        let path = root.join(file);
        println!("cargo::rerun-if-changed={}", path.display());
        shell.push_str("<script>\n");
        shell.push_str(&fs::read_to_string(path).expect("missing UI script"));
        shell.push_str("\n</script>\n");
    }
    shell.push_str(&html[body_end..]);

    let out = PathBuf::from(env::var("OUT_DIR").unwrap()).join("shell.html");
    fs::write(out, shell).expect("could not write shell.html");
}
