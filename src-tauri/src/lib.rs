pub mod batch;
pub mod log;
pub mod preview_server;
pub mod pot_server;
pub mod commands;
pub mod download;
pub mod metadata;
pub mod resolver;
pub mod sidecar;

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use tauri::{menu::{MenuBuilder, MenuItemBuilder}, tray::TrayIconBuilder, Manager, WindowEvent};

pub struct AppState {
    pub settings: std::sync::Mutex<commands::Settings>,
    pub settings_path: PathBuf,
    pub running: AtomicBool,
}

/// Shared cancellation state for the download batch. `cancel_job` sets the flag
/// and kills the registered sidecar child; the batch loop checks it between
/// tracks so a cancel actually stops work instead of only hiding the UI.
pub struct JobState {
    pub cancel: AtomicBool,
    pub child_pid: std::sync::Mutex<Option<u32>>,
}

impl Default for JobState {
    fn default() -> Self {
        Self { cancel: AtomicBool::new(false), child_pid: std::sync::Mutex::new(None) }
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .setup(|app| {
        // --- private Node runtime for PO tokens ---
        let _pot = pot_server::PotServer::start(app.handle());
        if _pot.is_some() {
            // SAFETY: runs in `.setup()` on the main thread before Tauri's async
            // runtime threads are spawned. No other thread can be doing a
            // concurrent `getenv()` at this point, so `setenv()` here is
            // sound despite the function being marked unsafe in Rust 2024.
            unsafe { std::env::set_var("YTDLP_POT_URL", "http://127.0.0.1:4416"); }
            eprintln!("[pot_server] started on :4416");
        } else {
            eprintln!("[pot_server] not started (PO tokens disabled)");
        }
        app.manage(std::sync::Mutex::new(_pot));

        // --- file logger: daver_log_<TIMESTAMP>.log beside the exe ---
        match log::init_logger(app.handle()) {
            Ok(p) => log::log_info("app", &format!("log file created: {}", p.display())),
            Err(e) => eprintln!("[logger] init failed: {e}"),
        }
        // --- local HTTP server for preview files (bypasses CORS on googlevideo.com) ---
        match preview_server::PreviewServer::start() {
            Ok(srv) => {
                let port = srv.port;
                app.manage(srv);
                log::log_info("preview_server", &format!("preview server listening on 127.0.0.1:{port}"));
            }
            Err(e) => log::log_error("preview_server", &format!("failed to start: {e}")),
        }

            const EXPIRY_UNIX: u64 = 1_893_456_000;
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            if now >= EXPIRY_UNIX {
                use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
                let should_update = app.dialog()
                    .message("This version of daver has expired.\n\nClick 'Update' to go to the latest release.")
                    .title("Version Expired").kind(MessageDialogKind::Error)
                    .buttons(MessageDialogButtons::OkCancelCustom("Update".into(), "Exit".into())).blocking_show();
                if should_update {
                    let url = "https://github.com/d3khan/daver/releases";
                    #[cfg(target_os = "windows")] let _ = std::process::Command::new("cmd").args(["/C", "start", url]).spawn();
                    #[cfg(target_os = "macos")] let _ = std::process::Command::new("open").arg(url).spawn();
                    #[cfg(target_os = "linux")] let _ = std::process::Command::new("xdg-open").arg(url).spawn();
                }
                std::process::exit(0);
            }
            let settings_path = app.path().app_config_dir()?.join("settings.json");
            let settings = commands::resolve_settings(&settings_path);
            app.manage(AppState { settings: std::sync::Mutex::new(settings), settings_path, running: AtomicBool::new(false) });
            app.manage(batch::BatchControl::default());
            app.manage(JobState::default());
            let quit = MenuItemBuilder::with_id("quit", "Quit").build(app)?;
            let show = MenuItemBuilder::with_id("show", "Show").build(app)?;
            let menu = MenuBuilder::new(app).items(&[&show, &quit]).build()?;
            let _tray = TrayIconBuilder::new().menu(&menu).icon(app.default_window_icon().expect("picture shws in tray").clone())
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "quit" => app.exit(0),
                    "show" => { if let Some(w) = app.get_webview_window("main") { let _ = w.show(); let _ = w.unminimize(); let _ = w.set_focus(); } }
                    _ => {}
                }).build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event { window.hide().unwrap(); api.prevent_close(); }
        })
        .invoke_handler(tauri::generate_handler![
            commands::resolve_input, commands::resolve_bulk_input, commands::search_youtube,
            commands::probe_size, commands::probe_sizes, commands::resolve_target, commands::download_track, commands::pick_folder,
            commands::get_settings, commands::save_settings, commands::delete_orphaned_files,
            commands::get_preview, commands::get_history,
            commands::log_trace, commands::log_debug, commands::log_info, commands::log_warn, commands::log_error,
            commands::log_batch, commands::get_log_path,
            commands::cancel_job,
            batch::resume_batch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}