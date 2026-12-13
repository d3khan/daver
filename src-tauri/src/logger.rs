use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static LOG_WRITER: OnceLock<Mutex<BufWriter<File>>> = OnceLock::new();
static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();

fn fmt_timestamp_ms() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let millis = now.subsec_millis();
    // Convert unix seconds to date-time manually (avoid chrono dependency)
    let days = secs / 86400;
    let rem = secs % 86400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    // Civil-from-days algorithm (Howard Hinnant)
    let z = days as i64 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", y, m, d, hour, min, sec, millis)
}

fn fmt_filename_timestamp() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let days = secs / 86400;
    let rem = secs % 86400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let z = days as i64 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{:04}{:02}{:02}_{:02}{:02}{:02}", y, m, d, hour, min, sec)
}

pub fn init_logger() -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe()
        .map_err(|e| format!("Failed to get exe path: {e}"))?
        .parent()
        .ok_or("No parent directory for exe")?
        .to_path_buf();

    let ts = fmt_filename_timestamp();
    let log_path = exe_dir.join(format!("daver_log_{}.log", ts));

    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("Failed to create log file {}: {e}", log_path.display()))?;

    let writer = BufWriter::new(file);
    LOG_WRITER.set(Mutex::new(writer)).map_err(|_| "Logger already initialized".to_string())?;
    let _ = LOG_PATH.set(log_path.clone());

    log_info("app", &format!("=== daver started — log file: {} ===", log_path.display()));
    Ok(log_path)
}

pub fn log_path() -> Option<PathBuf> { LOG_PATH.get().cloned() }

fn write_log(level: &str, module: &str, msg: &str) {
    if let Some(writer) = LOG_WRITER.get() {
        if let Ok(mut w) = writer.lock() {
            let ts = fmt_timestamp_ms();
            let line = format!("[{}] [{}] [{}] {}\n", level, ts, module, msg);
            let _ = w.write_all(line.as_bytes());
            let _ = w.flush();
        }
    }
}

pub fn log_trace(module: &str, msg: &str) { write_log("TRACE", module, msg); }
pub fn log_debug(module: &str, msg: &str) { write_log("DEBUG", module, msg); }
pub fn log_info(module: &str, msg: &str) { write_log("INFO", module, msg); }
pub fn log_warn(module: &str, msg: &str) { write_log("WARN", module, msg); }
pub fn log_error(module: &str, msg: &str) { write_log("ERROR", module, msg); }
