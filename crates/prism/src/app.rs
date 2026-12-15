//! CEF application object: switches for every process, start-up for the main one.

use cef::*;

wrap_app! {
    pub struct PrismApp;

    impl App {
        fn on_before_command_line_processing(
            &self,
            process_type: Option<&CefString>,
            command_line: Option<&mut CommandLine>,
        ) {
            // Only the main process: it passes what children need on to them.
            let is_main = process_type.map(|p| p.to_string().is_empty()).unwrap_or(true);
            if let (true, Some(command_line)) = (is_main, command_line) {
                crate::privacy::apply_switches(command_line);
            }
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(PrismBrowserProcess::new())
        }
    }
}

wrap_browser_process_handler! {
    struct PrismBrowserProcess;

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            crate::privacy::apply_prefs();
            crate::tabs::start_shield();
            crate::ui::open_window();
        }
    }
}
