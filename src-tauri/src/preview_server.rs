use std::collections::HashMap;
use std::io::{BufReader, Read, Seek, SeekFrom, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub struct PreviewServer {
    pub port: u16,
    files: Arc<Mutex<HashMap<String, (PathBuf, Instant)>>>,
}

fn content_type(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    match ext.as_str() {
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "m4a" => "audio/mp4",
        "mp3" => "audio/mpeg",
        "opus" | "ogg" => "audio/ogg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// Parse a "bytes=..." Range spec into an inclusive (start, end) pair.
/// Supports "bytes=S-E", "bytes=S-" and "bytes=-S" (suffix). Returns None
/// for unsatisfiable or malformed ranges so the caller can serve the full file.
fn parse_range(spec: &str, size: u64) -> Option<(u64, u64)> {
    if size == 0 { return None; }
    let r = spec.trim().strip_prefix("bytes=")?;
    let (s, e) = r.split_once('-')?;
    let s = s.trim();
    let e = e.trim();
    if s.is_empty() && e.is_empty() { return None; }
    if s.is_empty() {
        let n: u64 = e.parse().ok()?;
        if n == 0 { return None; }
        let start = size.saturating_sub(n);
        return Some((start, size - 1));
    }
    let start: u64 = s.parse().ok()?;
    if start >= size { return None; }
    let end = if e.is_empty() {
        size - 1
    } else {
        e.parse::<u64>().ok()?.min(size - 1)
    };
    if end < start { return None; }
    Some((start, end))
}

fn send_404(stream: &mut std::net::TcpStream) {
    let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    let _ = stream.flush();
}

fn stream_file(stream: &mut std::net::TcpStream, path: &Path, start: u64, len: u64) {
    let file = match std::fs::File::open(path) { Ok(f) => f, Err(_) => return };
    let mut reader = BufReader::new(file);
    if reader.seek(SeekFrom::Start(start)).is_err() { return; }
    let mut buf = vec![0u8; 65536];
    let mut remaining = len;
    while remaining > 0 {
        let want = buf.len().min(remaining as usize);
        match reader.read(&mut buf[..want]) {
            Ok(0) => break,
            Ok(k) => {
                if stream.write_all(&buf[..k]).is_err() { break; }
                remaining -= k as u64;
            }
            Err(_) => break,
        }
    }
    let _ = stream.flush();
}

impl PreviewServer {
    pub fn start() -> Result<Arc<Self>, String> {
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("preview server bind failed: {e}"))?;
        let port = listener.local_addr()
            .map_err(|e| format!("preview server addr failed: {e}"))?
            .port();
        let files: Arc<Mutex<HashMap<String, (PathBuf, Instant)>>> = Arc::new(Mutex::new(HashMap::new()));
        let files_clone = files.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                if let Ok(mut stream) = stream {
                    let files = files_clone.clone();
                    thread::spawn(move || {
                        let mut buf = [0u8; 8192];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let mut lines = req.lines();
                        let first_line = lines.next().unwrap_or("");
                        let parts: Vec<&str> = first_line.split_whitespace().collect();
                        if parts.len() < 2 || parts[0] != "GET" {
                            send_404(&mut stream);
                            return;
                        }
                        let token = match parts[1].strip_prefix("/preview/") {
                            Some(t) => t.split('?').next().unwrap_or("").trim_end_matches('/').to_string(),
                            None => { send_404(&mut stream); return; }
                        };
                        let path = {
                            let guard = files.lock().unwrap();
                            match guard.get(&token) {
                                Some((p, _)) => p.clone(),
                                None => { send_404(&mut stream); return; }
                            }
                        };
                        let size = match std::fs::metadata(&path) {
                            Ok(m) => m.len(),
                            Err(_) => { send_404(&mut stream); return; }
                        };
                        let ct = content_type(&path);
                        // HTTP Range support: lets the <video>/<audio> element
                        // seek without loading (or streaming) the whole file.
                        let range_spec = lines.find(|l| l.len() > 6 && l[..6].eq_ignore_ascii_case("range:"))
                            .map(|l| l[6..].trim().to_string());
                        if let Some(spec) = range_spec.as_deref() {
                            if let Some((start, end)) = parse_range(spec, size) {
                                let len = end - start + 1;
                                let header = format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Type: {}\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                                    ct, len, start, end, size
                                );
                                if stream.write_all(header.as_bytes()).is_ok() {
                                    stream_file(&mut stream, &path, start, len);
                                }
                                return;
                            }
                        }
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                            ct, size
                        );
                        if stream.write_all(header.as_bytes()).is_ok() {
                            stream_file(&mut stream, &path, 0, size);
                        }
                    });
                }
            }
        });
        Ok(Arc::new(Self { port, files }))
    }

    pub fn register(&self, file_path: PathBuf) -> String {
        let token = Uuid::new_v4().simple().to_string();
        let mut guard = self.files.lock().unwrap();
        guard.insert(token.clone(), (file_path, Instant::now()));
        // Cleanup expired entries (older than 10 minutes)
        if guard.len() > 20 {
            let cutoff = Instant::now() - Duration::from_secs(600);
            let expired: Vec<String> = guard.iter()
                .filter(|(_, (_, t))| *t < cutoff)
                .map(|(k, _)| k.clone())
                .collect();
            for k in expired {
                if let Some((p, _)) = guard.remove(&k) {
                    let _ = std::fs::remove_file(&p);
                    if let Some(parent) = p.parent() {
                        let _ = std::fs::remove_dir(parent);
                    }
                }
            }
        }
        token
    }

    pub fn url(&self, token: &str) -> String {
        format!("http://127.0.0.1:{}/preview/{}", self.port, token)
    }
}
