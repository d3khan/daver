use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub struct PreviewServer {
    pub port: u16,
    files: Arc<Mutex<HashMap<String, (PathBuf, Instant)>>>,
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
                        let first_line = req.lines().next().unwrap_or("");
                        let parts: Vec<&str> = first_line.split_whitespace().collect();
                        if parts.len() >= 2 && parts[0] == "GET" {
                            let url_path = parts[1];
                            if let Some(token) = url_path.strip_prefix("/preview/") {
                                let token = token.trim_end_matches('/').trim_end_matches('?');
                                let serve = {
                                    let guard = files.lock().unwrap();
                                    match guard.get(token) {
                                        Some((p, _)) => (true, p.clone()),
                                        None => (false, PathBuf::new()),
                                    }
                                };
                                if serve.0 {
                                    if let Ok(data) = std::fs::read(&serve.1) {
                                        let ext = serve.1.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
                                        let ct = match ext.as_str() {
                                            "mp4" | "m4v" => "video/mp4",
                                            "webm" => "video/webm",
                                            "m4a" => "audio/mp4",
                                            "mp3" => "audio/mpeg",
                                            "opus" | "ogg" => "audio/ogg",
                                            "wav" => "audio/wav",
                                            _ => "application/octet-stream",
                                        };
                                        let header = format!(
                                            "HTTP/1.1 200 OK\r\nContent-Type: {}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                                            ct,
                                            data.len()
                                        );
                                        let _ = stream.write_all(header.as_bytes());
                                        let _ = stream.write_all(&data);
                                        let _ = stream.flush();
                                    }
                                } else {
                                    let header = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                    let _ = stream.write_all(header.as_bytes());
                                    let _ = stream.flush();
                                }
                            } else {
                                let header = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                                let _ = stream.write_all(header.as_bytes());
                                let _ = stream.flush();
                            }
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
