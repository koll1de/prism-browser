//! Prism's local-only companion. The main process owns the ports and
//! constructs commands. No web page can directly reach this helper.
use filters::Filters;
use reservations::Reservations;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, BufRead, Read};
use ui::Tabs;

mod filters;
mod paths;
mod reservations;
mod ui;

// Reuse the CEF app's data validation, sidecar execution and quarantine
// without bringing browser-engine bindings into this binary.
#[allow(dead_code)]
#[path = "../../../../crates/prism/src/paths.rs"]
mod common_paths;
#[path = "../../../../crates/prism/src/downloads.rs"]
mod downloads;
#[path = "../../../../crates/prism/src/media.rs"]
mod media;
#[path = "../../../../crates/prism/src/media_plan.rs"]
mod media_plan;
#[path = "../../../../crates/prism/src/media_probe.rs"]
mod media_probe;
#[path = "../../../../crates/prism/src/media_worker.rs"]
mod media_worker;
#[cfg_attr(feature = "offline-clamav", path = "clamav.rs")]
#[cfg_attr(
    not(feature = "offline-clamav"),
    path = "../../../../crates/prism/src/scan.rs"
)]
mod scan;

const MAX_FRAME: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(tag = "cmd", rename_all = "snake_case")]
enum Command {
    Ready,
    // Keep the existing wire name for the browser pause/resume switch.
    #[serde(rename = "vpn")]
    Network {
        on: bool,
    },
    Sync {
        cur: u32,
        show: bool,
        #[serde(default)]
        modal: bool,
    },
    Document {
        tab: u32,
        url: String,
    },
    Check {
        id: u64,
        url: String,
        source: String,
        kind: String,
        #[serde(default)]
        sibling: bool,
    },
    Allow {
        host: String,
        allow: bool,
    },
    ListBegin {
        file: String,
    },
    ListChunk {
        file: String,
        text: String,
    },
    ListEnd {
        file: String,
    },
    ListAbort,
    Reserve {
        id: u32,
    },
    ReserveVideo {
        id: u32,
        directory: std::path::PathBuf,
    },
    DownloadStart {
        id: u32,
        name: String,
    },
    DownloadDone {
        id: u32,
        ok: bool,
    },
    OpenDownload {
        id: u32,
    },
    ProbeMedia {
        tab: u32,
        id: u32,
    },
    Probed {
        tab: u32,
        id: u32,
        url: String,
        value: Value,
    },
    SelectPost {
        tab: u32,
        id: u32,
        url: String,
    },
    PlayTiktok {
        tab: u32,
        id: u32,
    },
    StopTiktok {
        tab: u32,
        id: u32,
    },
    PinPreview {
        tab: u32,
        id: u32,
    },
    UnpinPreview {
        tab: u32,
        id: u32,
    },
    SaveVideo {
        tab: u32,
        id: u32,
        start: Option<u32>,
        end: Option<u32>,
        action: Option<String>,
    },
    CancelVideo {
        id: u32,
    },
}

struct Host {
    filters: Filters,
    slots: Reservations,
    tabs: Tabs,
    online: bool,
}

impl Host {
    fn pause(&mut self) {
        self.online = false;
        self.tabs.clear();
        self.filters.cancel();
        self.slots.cancel();
        media::cancel_all();
    }

    fn execute(&mut self, command: Command) {
        use Command::*;
        match command {
            Ready => self.filters.ready(),
            Network { on: false } => self.pause(),
            Network { on: true } => self.online = true,
            Allow { host, allow } => self.filters.allow(&host, allow),
            OpenDownload { id } => downloads::reveal(id),
            Check { id, .. } if !self.online => {
                ui::emit(json!({"evt":"decision","id":id,"block":null,"paused":true}));
            }
            Reserve { id } | ReserveVideo { id, .. } if !self.online => {
                ui::emit(json!({"evt":"reserved","id":id,"path":null}));
            }
            _ if !self.online => (),
            Check {
                id,
                url,
                source,
                kind,
                sibling,
            } => self.filters.check(id, &url, &source, &kind, sibling),
            ListBegin { file } => self.filters.list_begin(&file),
            ListChunk { file, text } => self.filters.list_chunk(&file, &text),
            ListEnd { file } => self.filters.list_end(&file),
            ListAbort => self.filters.cancel(),
            Sync { cur, show, modal } => self.tabs.sync(cur, show && !modal),
            Document { tab, url } => self.tabs.document(tab, url),
            Reserve { id } => self.slots.reserve(id),
            ReserveVideo { id, directory } => self.slots.reserve_video(id, &directory),
            DownloadStart { id, name } => self.slots.start(id, name),
            DownloadDone { id, ok } => self.slots.done(id, ok),
            ProbeMedia { tab, id } => self.tabs.probe(tab, id),
            Probed {
                tab,
                id,
                url,
                value,
            } => self.tabs.probed(tab, id, &url, value),
            SelectPost { tab, id, url } => self.tabs.select_post(tab, id, &url),
            PlayTiktok { tab, id } => media::preview(tab, id),
            StopTiktok { tab, id } => media::close_preview(tab, id),
            PinPreview { tab, id } => {
                if ui::active_web_tab(tab) {
                    media::pin_preview(tab, id, true);
                }
            }
            UnpinPreview { tab, id } => media::pin_preview(tab, id, false),
            SaveVideo {
                tab,
                id,
                start,
                end,
                action,
            } => {
                media::save(tab, id, start, end, action.as_deref() == Some("original"));
            }
            CancelVideo { id } => media::cancel(id),
        }
    }
}

fn read_commands(
    mut input: impl BufRead,
    mut dispatch: impl FnMut(Option<Command>),
) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let size = (&mut input)
            .take(MAX_FRAME as u64 + 1)
            .read_until(b'\n', &mut line)?;
        if size == 0 {
            return Ok(());
        }
        // Never reinterpret the tail of an oversized or unterminated frame
        // as a new command. Closing the pipe terminates incomplete transfers.
        if size > MAX_FRAME || !line.ends_with(b"\n") {
            return Err(io::ErrorKind::InvalidData.into());
        }
        dispatch(serde_json::from_slice(&line).ok());
    }
}

fn main() -> io::Result<()> {
    paths::init()?;
    let mut host = Host {
        filters: Filters::new(),
        slots: Reservations::default(),
        tabs: Tabs::default(),
        online: true,
    };
    let result = read_commands(io::stdin().lock(), |command| match command {
        Some(command) => host.execute(command),
        None => host.filters.cancel(),
    });
    host.pause();
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_pause_switch_requires_a_boolean() {
        let parse = |value: Value| serde_json::from_value::<Command>(value);
        for expected in [false, true] {
            assert!(matches!(
                parse(json!({"cmd":"vpn", "on":expected})),
                Ok(Command::Network { on }) if on == expected
            ));
        }
        assert!(parse(json!({"cmd":"vpn"})).is_err());
        assert!(parse(json!({"cmd":"vpn","on":"false"})).is_err());
    }

    #[test]
    fn only_complete_bounded_commands_are_dispatched() {
        let input = b"{\"cmd\":\"ready\"}\ninvalid\n{\"cmd\":\"probe_media\",\"tab\":2,\"id\":3}\n";
        let mut frames = Vec::new();
        read_commands(&input[..], |cmd| frames.push(cmd)).unwrap();
        assert!(matches!(
            frames.as_slice(),
            [
                Some(Command::Ready),
                None,
                Some(Command::ProbeMedia { tab: 2, id: 3 })
            ]
        ));
        assert!(read_commands(&b"{\"cmd\":\"ready\"}"[..], |_| panic!()).is_err());
        let oversized = vec![b' '; MAX_FRAME + 1];
        assert!(read_commands(oversized.as_slice(), |_| panic!()).is_err());
    }
}
