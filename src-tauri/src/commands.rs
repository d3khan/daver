use crate::log;
use crate::metadata::TrackMeta;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::DialogExt;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default = "default_source")] pub source: String,
    #[serde(default)] pub output_dir: Option<String>,
    #[serde(default = "default_media_mode")] pub media_mode: String,
    #[serde(default)] pub overwrite: bool,
}
fn default_source() -> String { "none".into() }
fn default_media_mode() -> String { "audio".into() }
impl Default for Settings {
    fn default() -> Self { Self { source: "none".into(), output_dir: None, media_mode: "audio".into(), overwrite: false } }
}
pub fn resolve_settings(path: &std::path::Path) -> Settings {
    if path.exists() { if let Ok(text) = fs::read_to_string(path) { if let Ok(s) = serde_json::from_str(&text) { return s; } } }
    Settings::default()
}
#[tauri::command(rename_all = "camelCase")]
pub async fn get_settings(app: AppHandle) -> Result<Settings, String> {
    let path = app.path().app_config_dir().map_err(|e| format!("Cannot resolve config dir: {e}"))?.join("settings.json");
    Ok(resolve_settings(&path))
}
#[tauri::command(rename_all = "camelCase")]
pub async fn save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let dir = app.path().app_config_dir().map_err(|e| format!("Cannot resolve config dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Cannot create config dir: {e}"))?;
    let path = dir.join("settings.json");
    let text = serde_json::to_string_pretty(&settings).map_err(|e| format!("Serialize settings: {e}"))?;
    fs::write(&path, text).map_err(|e| format!("Write settings: {e}"))?;
    Ok(settings)
}
fn civil_from_days(z: i64) -> (u32, u32, u32) {
    let z = z + 719468;
    let era = (if z >= 0 { z } else { z - 146096 }) / 146097;
    let doe = (z - era * 146097) as u32;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y as u32, m, d)
}

fn utc_timestamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let days = (secs / 86400) as i64;
    let s_in_day = (secs % 86400) as u32;
    let (y, m, d) = civil_from_days(days);
    let h = s_in_day / 3600;
    let mn = (s_in_day % 3600) / 60;
    let s = s_in_day % 60;
    format!("{:04}{:02}{:02}_{:02}{:02}{:02}", y, m, d, h, mn, s)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct TrackResult {
    pub id: String, pub title: String, pub artist: String,
    pub cover_url: Option<String>, pub year: Option<String>,
    pub duration_ms: u64, pub folder_name: Option<String>,
    pub playlist_cover_url: Option<String>,
    pub preview_url: Option<String>,
}
fn to_result(t: TrackMeta) -> TrackResult {
    TrackResult { id: t.id, title: t.title, artist: t.artists.join(", "),
        cover_url: t.cover_url, year: t.release_date, duration_ms: t.duration_ms, folder_name: t.folder_name,
        playlist_cover_url: t.playlist_cover_url, preview_url: t.preview_url }
}
#[tauri::command(rename_all = "camelCase")]
pub async fn resolve_input(app: AppHandle, input: String, media_mode: Option<String>) -> Result<Vec<TrackResult>, String> {
    let mode = media_mode.unwrap_or_else(|| "audio".to_string());
    let tracks = crate::resolver::resolve(&app, &input, &mode).await?;
    Ok(tracks.into_iter().map(to_result).collect())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn resolve_bulk_input(app: AppHandle, inputs: Vec<String>, media_mode: Option<String>) -> Result<Vec<TrackResult>, String> {
    let mode = media_mode.unwrap_or_else(|| "audio".to_string());
    let mut all = Vec::new();
    for input in inputs { let t = input.trim(); if t.is_empty() { continue; } if let Ok(tracks) = crate::resolver::resolve(&app, t, &mode).await { all.extend(tracks); } }
    Ok(all.into_iter().map(to_result).collect())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn search_youtube(app: AppHandle, query: String, limit: Option<u32>, media_mode: Option<String>) -> Result<Vec<TrackResult>, String> {
    let mode = media_mode.unwrap_or_else(|| "audio".to_string());
    let metas = crate::resolver::search(&app, &query, limit.unwrap_or(20), &mode).await?;
    Ok(metas.into_iter().map(to_result).collect())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn probe_size(app: AppHandle, url: String, quality: Option<String>, fast: Option<bool>) -> Result<serde_json::Value, String> {
    let q = quality.unwrap_or_else(|| "best".to_string());
    let args: Vec<&str> = if fast.unwrap_or(false) {
        vec!["--formats-fast", url.as_str(), q.as_str()]
    } else {
        vec!["--formats", url.as_str(), q.as_str()]
    };
    crate::sidecar::call(&app, "daver-searcher", &args).await
}

/// Batch size probe: one sidecar process for every URL instead of 2N process
/// launches. Returns {"results": {url: {"qualities": [...], "terminal": bool,
/// "reason": ...}}, ...}. `neededQualities` (heights or bitrates for the current
/// media mode) lets the sidecar mark tracks that lack any of them as terminal
/// instead of re-probing them on every pass.
#[tauri::command(rename_all = "camelCase")]
pub async fn probe_sizes(app: AppHandle, urls: Vec<String>, quality: Option<String>, fast: Option<bool>, needed_qualities: Option<Vec<i64>>, allow_full_fallback: Option<bool>) -> Result<serde_json::Value, String> {
    let q = quality.unwrap_or_else(|| "best".to_string());
    let urls_json = serde_json::to_string(&urls).map_err(|e| format!("Serialize probe urls: {e}"))?;
    let fast_arg = if fast.unwrap_or(false) { "fast" } else { "" };
    let needed_json = match needed_qualities.as_ref() {
        Some(v) if !v.is_empty() => serde_json::to_string(v).unwrap_or_else(|_| "[]".to_string()),
        _ => String::new(),
    };
    // "fast-only" tells the sidecar not to pay for a full extraction when the
    // fast probe yields nothing; the learning sample uses "full".
    let fallback = if allow_full_fallback.unwrap_or(true) { "full" } else { "fast-only" };
    let args = vec!["--formats-batch", urls_json.as_str(), q.as_str(), fast_arg, needed_json.as_str(), fallback];
    crate::sidecar::call_with_timeout(&app, "daver-searcher", &args, Duration::from_secs(600)).await
}
#[tauri::command(rename_all = "camelCase")]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, String> {
    let folder = app.dialog().file().set_title("Choose output folder").blocking_pick_folder();
    Ok(folder.map(|p| p.to_string()))
}
/// Cancel the active download batch: set the shared flag and tear down the
/// running sidecar (flag + process tree). The UI fires this without awaiting so
/// a stuck kill can never block a new search.
#[tauri::command]
pub async fn cancel_job(state: tauri::State<'_, crate::JobState>) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    state.cancel.store(true, Ordering::SeqCst);
    let pid = *state.child_pid.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(pid) = pid {
        std::thread::spawn(move || crate::sidecar::kill_process_tree(pid));
    }
    Ok(())
}
#[tauri::command(rename_all = "camelCase")]
pub async fn download_track(app: AppHandle, tracks: Vec<TrackResult>, output_dir: String, mode: Option<String>, media_mode: Option<String>, quality: Option<String>, bulk: Option<bool>, job_id: Option<String>) -> Result<(), String> {
    let job_id = job_id.filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("job-{}", uuid::Uuid::new_v4()));
    let mut out_path = PathBuf::from(&output_dir);
    if bulk.unwrap_or(false) {
        let stamp = utc_timestamp();
        let mut candidate = out_path.join(format!("bulk_download_{stamp}"));
        let mut n = 1u32;
        while candidate.exists() {
            candidate = out_path.join(format!("bulk_download_{stamp}_{n}"));
            n += 1;
        }
        std::fs::create_dir_all(&candidate).map_err(|e| format!("Cannot create bulk folder: {e}"))?;
        out_path = candidate;
    }
    let overwrite = mode.as_deref() == Some("download");
    let media = match media_mode.as_deref().unwrap_or("audio").to_lowercase().as_str() { "video" => "video", _ => "audio", };
    let quality = quality.unwrap_or_else(|| "best".to_string());
    let title = tracks.first().and_then(|t| t.folder_name.clone()).unwrap_or_else(|| tracks.first().map(|t| t.title.clone()).unwrap_or_default());
    let track_count = tracks.len();
    let metas: Vec<TrackMeta> = tracks.into_iter().map(|t| TrackMeta { id: t.id, title: t.title, artists: t.artist.split(", ").map(|s| s.to_string()).collect(), cover_url: t.cover_url, release_date: t.year, duration_ms: t.duration_ms, folder_name: t.folder_name, playlist_cover_url: t.playlist_cover_url, preview_url: t.preview_url, ..Default::default() }).collect();
    let mode_str = if overwrite { "download" } else { "sync" };
    let media_str = media.to_string();
    let qual = quality.clone();
    let folder_str = out_path.to_string_lossy().to_string();
    let stamp = utc_timestamp();
    let result = crate::download::download_batch(&app, metas, &out_path, overwrite, media, &quality, &job_id).await;
    let status = if result.is_ok() { "done" } else { "error" };
    append_history(&app, HistoryEntry {
        title, folder: folder_str, mode: mode_str.to_string(), media_mode: media_str,
        quality: qual, track_count, status: status.to_string(), timestamp: stamp,
    });
    result
}
#[tauri::command(rename_all = "camelCase")]
pub async fn resolve_target(app: AppHandle, query: String, song: String, artist: String, media_mode: Option<String>, duration_s: Option<f64>) -> Result<serde_json::Value, String> {
    let mode = media_mode.unwrap_or_else(|| "audio".to_string());
    let dur = duration_s.map(|d| format!("{}", d)).unwrap_or_default();
    crate::sidecar::call(&app, "daver-searcher", &["--target", query.as_str(), song.as_str(), artist.as_str(), mode.as_str(), dur.as_str()]).await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn delete_orphaned_files(files: Vec<String>, state_path: String) -> Result<(), String> {
    for p in &files { let path = std::path::Path::new(p); if path.exists() { let _ = std::fs::remove_file(path); } }
    crate::download::state::remove_files_from_manifest(std::path::Path::new(&state_path), &files);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_preview(app: AppHandle, query: String, song: String, artist: String, media_mode: Option<String>, duration_s: Option<f64>) -> Result<serde_json::Value, String> {
    let mode = media_mode.unwrap_or_else(|| "audio".to_string());
    let dur = duration_s.map(|d| format!("{}", d)).unwrap_or_default();

    let server = app.state::<std::sync::Arc<crate::preview_server::PreviewServer>>()
        .inner().clone();

    let tmp = std::env::temp_dir().join(format!("daver_preview_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp).map_err(|e| format!("Cannot create preview temp dir: {e}"))?;
    let out_dir = tmp.to_string_lossy().to_string();

    // Generate only the requested preview first; try the other mode only as a
    // fallback when the requested one fails.
    let order: Vec<&str> = if mode == "video" { vec!["video", "audio"] } else { vec!["audio", "video"] };
    let mut audio_url: Option<String> = None;
    let mut video_url: Option<String> = None;
    let mut dur_out: Option<f64> = None;
    let mut target: Option<String> = None;

    for m in order {
        let args = vec![
            "--preview-file",
            query.as_str(),
            song.as_str(),
            artist.as_str(),
            m,
            dur.as_str(),
            out_dir.as_str(),
        ];
        match crate::sidecar::call_with_timeout(&app, "daver-searcher", &args, Duration::from_secs(90)).await {
            Ok(v) => {
                if let Some(fp) = v["file_path"].as_str() {
                    let token = server.register(PathBuf::from(fp));
                    let url = server.url(&token);
                    if m == "audio" {
                        audio_url = Some(url);
                    } else {
                        video_url = Some(url);
                    }
                    if dur_out.is_none() {
                        dur_out = v["duration_s"].as_f64();
                    }
                    if target.is_none() {
                        target = v["target"].as_str().map(|s| s.to_string());
                    }
                    break;
                }
                log::log_warn("preview", &format!("preview-file {m} produced no file"));
            }
            Err(e) => {
                log::log_warn("preview", &format!("preview-file {m} failed: {e}"));
            }
        }
    }

    if audio_url.is_none() && video_url.is_none() {
        let _ = std::fs::remove_dir_all(&tmp);
        return Err("No preview could be downloaded for that track.".to_string());
    }

    let mut result = serde_json::json!({
        "status": "success",
        "audioUrl": audio_url,
        "videoUrl": video_url,
        "durationS": dur_out,
        "target": target,
    });
    result["_tmp_dir"] = serde_json::Value::String(out_dir);
    Ok(result)
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub title: String,
    pub folder: String,
    pub mode: String,
    pub media_mode: String,
    pub quality: String,
    pub track_count: usize,
    pub status: String,
    pub timestamp: String,
}

fn history_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map(|d| d.join("history.json")).map_err(|e| format!("Cannot resolve config dir: {e}"))
}

fn read_history(path: &PathBuf) -> Vec<HistoryEntry> {
    if path.exists() {
        if let Ok(text) = fs::read_to_string(path) {
            if let Ok(v) = serde_json::from_str(&text) { return v; }
        }
    }
    Vec::new()
}

pub fn append_history(app: &AppHandle, entry: HistoryEntry) {
    let Ok(path) = history_path(app) else { return };
    let mut all = read_history(&path);
    all.push(entry);
    if all.len() > 100 { let excess = all.len() - 100; all.drain(0..excess); }
    let _ = fs::write(&path, serde_json::to_string_pretty(&all).unwrap_or_default());
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_history(app: AppHandle, limit: Option<usize>) -> Result<Vec<HistoryEntry>, String> {
    let path = history_path(&app)?;
    let mut all = read_history(&path);
    all.reverse();
    let n = limit.unwrap_or(50).min(100);
    Ok(all.into_iter().take(n).collect())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn log_trace(module: String, msg: String) { log::log_trace(&module, &msg); }

#[tauri::command(rename_all = "camelCase")]
pub async fn log_debug(module: String, msg: String) { log::log_debug(&module, &msg); }

#[tauri::command(rename_all = "camelCase")]
pub async fn log_info(module: String, msg: String) { log::log_info(&module, &msg); }

#[tauri::command(rename_all = "camelCase")]
pub async fn log_warn(module: String, msg: String) { log::log_warn(&module, &msg); }

#[tauri::command(rename_all = "camelCase")]
pub async fn log_error(module: String, msg: String) { log::log_error(&module, &msg); }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LogBatchEntry {
    pub message: String,
    #[serde(default, rename = "type")] pub level: String,
}

/// Batched file logging: the frontend queues messages and flushes every 250 ms
/// so a chatty UI does not cost one IPC call per line.
#[tauri::command]
pub async fn log_batch(entries: Vec<LogBatchEntry>) {
    for e in &entries {
        match e.level.as_str() {
            "error" => log::log_error("app", &e.message),
            "warn" => log::log_warn("app", &e.message),
            _ => log::log_info("app", &e.message),
        }
    }
}

#[tauri::command(rename_all = "camelCase")]
pub async fn get_log_path() -> Result<Option<String>, String> {
    Ok(log::log_path().map(|p| p.to_string_lossy().to_string()))
}
