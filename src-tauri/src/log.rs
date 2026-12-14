use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::AppHandle;

static LOG_FILE: once_cell::sync::Lazy<Mutex<Option<BufWriter<File>>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(None));
static LOG_PATH: once_cell::sync::Lazy<Mutex<Option<PathBuf>>> =
    once_cell::sync::Lazy::new(|| Mutex::new(None));

fn timestamp() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = now.as_secs();
    let nanos = now.subsec_nanos();
    // Compute year/month/day/hour/min/sec from Unix timestamp
    let mut secs_remaining = secs as i64;
    let year = 1970 + (secs_remaining / 31536000);
    secs_remaining %= 31536000;
    let month = 1 + (secs_remaining / 2592000);
    secs_remaining %= 2592000;
    let day = 1 + (secs_remaining / 86400);
    secs_remaining %= 86400;
    let hour = secs_remaining / 3600;
    secs_remaining %= 3600;
    let minute = secs_remaining / 60;
    let second = secs_remaining % 60;
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}",
        year, month, day, hour, minute, second, nanos / 1_000_000)
}

fn log_dir(_app: &AppHandle) -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_default())
}

fn log_file_path(app: &AppHandle) -> PathBuf {
    let dir = log_dir(app);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    dir.join(format!("daver_log_{}.log", stamp))
}

pub fn init_logger(app: &AppHandle) -> Result<PathBuf, String> {
    let path = log_file_path(app);
    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("Cannot open log file: {e}"))?;
    let writer = BufWriter::new(file);
    *LOG_FILE.lock().unwrap() = Some(writer);
    *LOG_PATH.lock().unwrap() = Some(path.clone());
    Ok(path)
}

fn write(level: &str, module: &str, msg: &str) {
    let line = format!("[{}] [{}] [{}] {}\n", timestamp(), level, module, msg);
    if let Ok(mut guard) = LOG_FILE.lock() {
        if let Some(w) = guard.as_mut() {
            let _ = w.write_all(line.as_bytes());
            let _ = w.flush();
        }
    }
    eprintln!("{}", line.trim_end());
}

pub fn log_trace(module: &str, msg: &str) { write("TRACE", module, msg); }
pub fn log_debug(module: &str, msg: &str) { write("DEBUG", module, msg); }
pub fn log_info(module: &str, msg: &str) { write("INFO", module, msg); }
pub fn log_warn(module: &str, msg: &str) { write("WARN", module, msg); }
pub fn log_error(module: &str, msg: &str) { write("ERROR", module, msg); }

pub fn log_path() -> Option<PathBuf> {
    LOG_PATH.lock().unwrap().clone()
}
