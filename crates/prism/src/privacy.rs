//! Privacy defaults. This file is the place to audit: every switch and setting
//! below turns something off or keeps data local. Prism adds no telemetry,
//! crash reporting or analytics of its own.

use cef::*;
use std::sync::atomic::{AtomicBool, Ordering};

/// Chromium command-line switches set for every Prism process.
pub const SWITCHES: &[(&str, Option<&str>)] = &[
    // Background requests Chromium would otherwise make on its own.
    ("disable-background-networking", None),
    ("disable-component-update", None),
    ("disable-domain-reliability", None),
    ("disable-client-side-phishing-detection", None),
    ("disable-sync", None),
    ("disable-default-apps", None),
    ("disable-breakpad", None),
    ("no-pings", None),
    ("no-default-browser-check", None),
    ("no-first-run", None),
    // Google and ad-industry features.
    (
        "disable-features",
        Some(
            "MediaRouter,DialMediaRouteProvider,OptimizationHints,OptimizationGuideModelDownloading,\
             Translate,AutofillServerCommunication,InterestFeedContentSuggestions,\
             CertificateTransparencyComponentUpdater,SegmentationPlatform,PrivacySandboxAdsAPIs,\
             BrowsingTopics,InterestGroupStorage,Fledge,AttributionReportingCrossAppWeb,FedCm",
        ),
    ),
    // Restrict non-proxied WebRTC UDP. This does not mask the public IP.
    (
        "force-webrtc-ip-handling-policy",
        Some("disable_non_proxied_udp"),
    ),
];

pub fn apply_switches(command_line: &mut CommandLine) {
    for (name, value) in SWITCHES {
        let name = CefString::from(*name);
        match value {
            Some(value) => {
                command_line.append_switch_with_value(Some(&name), Some(&CefString::from(*value)))
            }
            None => command_line.append_switch(Some(&name)),
        }
    }
}

enum Pref {
    Str(&'static str),
    Bool(bool),
    Int(i32),
}

/// Browser settings, applied once when Prism starts.
const PREFS: &[(&str, Pref)] = &[
    (
        "webrtc.ip_handling_policy",
        Pref::Str("disable_non_proxied_udp"),
    ),
    // Nothing typed in the address bar is sent anywhere as you type.
    ("search.suggest_enabled", Pref::Bool(false)),
    ("alternate_error_pages.enabled", Pref::Bool(false)),
    ("translate.enabled", Pref::Bool(false)),
    ("spellcheck.use_spelling_service", Pref::Bool(false)),
    // Spellcheck dictionaries would be downloaded from Google.
    ("browser.enable_spellchecking", Pref::Bool(false)),
    // 2 = never preload pages you haven't opened.
    ("net.network_prediction_options", Pref::Int(2)),
    ("safebrowsing.enabled", Pref::Bool(false)),
    ("credentials_enable_service", Pref::Bool(false)),
    ("profile.password_manager_enabled", Pref::Bool(false)),
];

/// Must run on the UI thread after CEF has started.
///
/// Try global preferences first, then the active profile. Keep both DNS
/// preferences together so settings from different scopes never count as a pair.
pub fn apply_prefs() {
    let global = preference_manager_get_global();
    let profile = request_context_get_global_context();
    let doh =
        global.as_ref().is_some_and(configure_doh) || profile.as_ref().is_some_and(configure_doh);
    DOH_ON.store(doh, Ordering::SeqCst);
    if !doh {
        eprintln!("Prism: Chromium did not accept both secure DNS settings in one scope");
    }

    for (raw, pref) in PREFS {
        let name = CefString::from(*raw);
        let mut applied = false;
        if let Some(manager) = global.as_ref() {
            applied = set_pref(manager, &name, pref);
        }
        if !applied {
            if let Some(context) = profile.as_ref() {
                applied = set_pref(context, &name, pref);
            }
        }
        if !applied {
            eprintln!("Prism: Chromium did not accept the setting {raw}");
        }
    }
}

/// Both preferences were accepted. This does not verify a live DNS lookup.
pub static DOH_ON: AtomicBool = AtomicBool::new(false);

fn configure_doh(manager: &impl ImplPreferenceManager) -> bool {
    let mode = CefString::from("dns_over_https.mode");
    let templates = CefString::from("dns_over_https.templates");
    if manager.can_set_preference(Some(&mode)) != 1
        || manager.can_set_preference(Some(&templates)) != 1
    {
        return false;
    }

    // Set the resolver first. Never enable secure-only mode without a template.
    let mut previous = manager.preference(Some(&templates));
    let quad9 = Pref::Str("https://dns.quad9.net/dns-query");
    if !set_pref(manager, &templates, &quad9) {
        return false;
    }
    if set_pref(manager, &mode, &Pref::Str("secure")) {
        return true;
    }

    // Avoid leaving a partial configuration when Chromium rejects the mode.
    let mut error = CefString::default();
    if manager.set_preference(Some(&templates), previous.as_mut(), Some(&mut error)) != 1 {
        eprintln!("Prism: could not restore the previous DNS template");
    }
    false
}

fn set_pref(manager: &impl ImplPreferenceManager, name: &CefString, pref: &Pref) -> bool {
    if manager.can_set_preference(Some(name)) != 1 {
        return false;
    }
    let Some(mut value) = value_create() else {
        return false;
    };
    let populated = match pref {
        Pref::Str(s) => value.set_string(Some(&CefString::from(*s))),
        Pref::Bool(b) => value.set_bool(*b as _),
        Pref::Int(i) => value.set_int(*i),
    };
    if populated != 1 {
        return false;
    }
    let mut error = CefString::default();
    manager.set_preference(Some(name), Some(&mut value), Some(&mut error)) == 1
}
