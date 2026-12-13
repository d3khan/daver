# daver

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Release](https://img.shields.io/github/v/release/d3khan/daver?label=Latest%20Release)](https://github.com/d3khan/daver/releases)

A cross-platform desktop app (**Tauri v2 + Rust + Python**) that turns Spotify links, YouTube links, YouTube Music links, or plain search queries into properly tagged **MP3** or **MP4** files.

> **⚠️ Legal note:** Downloading copyrighted audio may violate the terms of service of the source sites and the rights of copyright holders. Use this only for content you are legally allowed to download — your own uploads, public-domain material, or with explicit permission. The author accepts no responsibility for misuse.

## 🚀 What's new in 0.3.9

**File-based logging replaces the on-screen activity log.** Every launch creates a new `daver_log_<YYYYMMDD_HHMMSS>.log` next to the app executable (no size limit, old logs preserved). Every line is tagged with a level — `TRACE`, `DEBUG`, `INFO`, `WARN`, `ERROR` — so you can grep/filter easily. The in-app log panel has been removed; the expanded activity panel now shows only the overall progress bar and per-track progress bars.

**Per-track progress bars now complete correctly.** Track status is resolved by parsing the track title from backend status messages ("Starting…", "Finished…", "Skipped…", "Running FFmpeg…") instead of guessing from the overall percentage. Post-processing ("Running FFmpegExtractAudio…", "moving files") shows 95%, and "Finished" snaps to 100% — no more stuck bars.

**Overall percentage always visible.** During byte-level downloads the overall % is now computed live as `(completedTracks + currentTrackFraction) / total`, so it never freezes. The percentage label is pinned with `flex-shrink: 0` and never gets pushed out by long song titles.

**Preview no longer fails with "Requested format is not available".** Preview format lists now end in `bestaudio` (which always resolves) instead of `best` (which errors when its top-ranked video formats need a PO token), and each preview mode (audio/video) independently falls back to PO-token extraction on any failure — a video failure no longer kills the audio preview.

## 🚀 What's new in 0.3.8

**Video preview now has audio.** Preview extraction restricted to combined formats (video+audio in one stream: 18, 22, 37, 38, 597-600, legacy combined formats) instead of falling back to video-only DASH formats that have no sound.

**Single Spotify track links work in single mode.** The quality dropdown is now populated immediately after search resolves a single track, so the download button enables without needing to click the result card first.

## 🚀 What's new in 0.3.7

**Fixed DPAPI error showing despite successful download.** The sidecar runner treated any stderr "ERROR:" line as failure — even yt-dlp's log for a failed fallback strategy that later succeeded. Now only the JSON success/error events on stdout determine outcome.

**Percentage display rounded to 2 decimals.** Both the progress bar counts and the download detail title now show `XX.YY%` for finer granularity.

**Search/activity results no longer clear on random clicks.** The global click handler that hid results when clicking outside UI controls has been removed. Results persist until replaced by a new search, and are only empty on initial app open.

**Progressive size probing for playlists.** The probe-generation cancellation that caused "0 → done" jumps and incomplete probing is removed for bulk probes (cache prevents duplicates). The "Pricing X / Y" counter now updates per track as sizes are resolved.

**Bulk quality dropdown auto-selects the single best quality.** Instead of showing all (quality, codec) combinations, the dropdown now groups by quality, picks the one covering the most tracks in the playlist (tie-break: higher bitrate/resolution), and shows only that option pre-selected — labeled with "X/Y tracks".

## 🚀 What's new in 0.3.6

**Fixed silent download failures.** The v0.3.5 retry logic aborted on the first non-bot error (e.g. Chrome not found) without trying fallback strategies. Now all strategies are always tried before failing.

**Fixed preview with no audio / video without sound.** Removed the webpo PO-token override that broke the PO token server fallback. Video preview now tries format 18 (combined audio+video) first so sound is always present.

**Fixed activity panel not expanding.** The CSS grid row was fixed at 44px, clipping the expanded 300px panel. Now uses `auto` so the panel visibly grows.

**Per-song size probe progress.** The UI now updates "Pricing X / Y" for every track (including cached ones) and logs each priced song to the activity log.

**Deduplicated quality dropdown.** Options are now keyed by (quality, codec) so no duplicate entries appear, and the option whose track count is closest to the total playlist size is auto-selected.

## 🚀 What's new in 0.3.5

**Automatic PO token extraction via Chrome cookies.** The downloader sidecar now tries `--cookies-from-browser chrome` first, so users with Chrome logged in get YouTube PO tokens automatically — no manual setup needed. Falls back gracefully if Chrome isn't available.

**webpo extractor support.** Added yt-dlp's newer `webpo` PO-token extractor, which can sometimes fetch tokens anonymously without any browser cookies.

**Smarter retry before verification modal.** The downloader now escalates through multiple extraction strategies (Chrome cookies → PO server → webpo → fast no-PO) before showing the "YouTube blocked" modal. Transient PO failures resolve without user intervention.

**Better batch-paused message.** The verification modal now clearly states that all fallback strategies were exhausted, instead of suggesting "watch a video" (which doesn't help since the sidecar can't access browser sessions).

## 🚀 What's new in 0.3.0

**Official studio audio, not music-video rips.** Audio downloads now resolve through the YouTube Music catalog via `ytmusicapi`, then score candidates to prefer album/art tracks (`MUSIC_VIDEO_TYPE_ATV`) over official videos, live takes, remixes, covers and sped-up edits. Matching uses the artist, title and track duration already known from Spotify metadata.

**Zero external binaries required.** Search, playlist expansion and downloads all run inside the frozen Python sidecar. You do **not** need `yt-dlp` installed on your system, and the app no longer shells out to it.

**Private FFmpeg, cached properly.** The app ships its own `daver-ffmpeg`, so it never overwrites or conflicts with your system FFmpeg. It is staged once into a persistent cache instead of a fresh temp copy per track — a 300-song playlist no longer leaves gigabytes in your temp folder.

**Smart data saver (YouTube sources only).** In Audio mode, if the track came from a YouTube link and you already have its video on disk, the app converts that local video to MP3 with the bundled FFmpeg — **zero bytes downloaded** — and embeds cover art plus title/artist tags. Spotify and search-metadata downloads always fetch fresh official audio instead.

**Cover art and settings actually persist.** Fixed a serialisation mismatch that stopped cover art and durations from reaching the UI, and stopped your output folder / media mode from being remembered between launches.

**Friendlier expiry.** When a build expires, the dialog offers an **Update** button that opens the releases page directly.

## ⚙️ How it works

1. **Resolve** — paste a Spotify track/playlist/album, a YouTube or YouTube Music link, or type a query. Metadata (title, artist, duration, cover) is resolved before anything downloads.
2. **Pick the source**
   - YouTube / YouTube Music link → used directly
   - Audio + anything else → YouTube Music catalog, scored for the official studio track
   - Video + anything else → YouTube search for the official video
3. **Download & organise** — files land in `Output/Playlist Name/Title - Artist.mp3` (videos go in a `videos/` subfolder), with embedded thumbnails and tags.
4. **Sync** — re-running a playlist skips what you already have, and offers to remove files for tracks that disappeared from the playlist. You always get a prompt before anything is deleted.

## 🛠️ Requirements (for building)

| Requirement | Notes |
| --- | --- |
| **Node.js 20+** | Tauri CLI and frontend tooling |
| **Rust (stable)** | Via `rustup`. On Windows you also need VS Build Tools (C++ workload) |
| **Python 3.10+** | Builds the two sidecars with PyInstaller |
| **Linux webkit deps** | `libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf` |

FFmpeg is downloaded and bundled automatically by CI. For local development, drop a copy into `src-tauri/binaries/` named `daver-ffmpeg-<your-target-triple>`.

## 🏗️ Build

### Install dependencies
```bash
npm install
pip install --force-reinstall "yt-dlp[default] @ https://github.com/yt-dlp/yt-dlp/archive/master.tar.gz"
pip install --force-reinstall git+https://github.com/sigma67/ytmusicapi.git
pip install pyinstaller requests spotifyscraper
```

### Build the sidecars

**Linux**
```bash
pyinstaller --onefile --name downloader --collect-all ytmusicapi --collect-all yt_dlp src-tauri/python/downloader.py
pyinstaller --onefile --name spotify_meta src-tauri/python/spotify_meta.py
mv dist/downloader   src-tauri/binaries/downloader-x86_64-unknown-linux-gnu
mv dist/spotify_meta src-tauri/binaries/spotify_meta-x86_64-unknown-linux-gnu
chmod +x src-tauri/binaries/*
```

**Windows**
```powershell
pyinstaller --onefile --name downloader --collect-all ytmusicapi --collect-all yt_dlp src-tauri/python/downloader.py
pyinstaller --onefile --name spotify_meta src-tauri/python/spotify_meta.py
move dist\downloader.exe   src-tauri\binaries\downloader-x86_64-pc-windows-msvc.exe
move dist\spotify_meta.exe src-tauri\binaries\spotify_meta-x86_64-pc-windows-msvc.exe
```

The `--collect-all` flags are required: `ytmusicapi` ships locale data and `yt_dlp` ships extractor assets that PyInstaller will not pick up otherwise.

### Run / package
```bash
cargo tauri dev      # develop
cargo tauri build    # produce installers
```

Installers are written to `src-tauri/target/release/bundle/`. Pushing a `v*` tag builds Windows and Linux installers automatically and attaches them to a draft release.

## ⚠️ Known limitations

- **MP4 cover art** is not embedded — yt-dlp needs AtomicParsley for MP4 thumbnails, which is not bundled. Audio (MP3) art works.
- **Album name and track number** are not yet written to file tags; title, artist and cover are.
- **yt-dlp is frozen at build time.** YouTube changes frequently, so older builds can start failing. Reinstall the latest release if downloads break.
- Free YouTube Music streams top out around 128 kbps AAC / 160 kbps Opus. MP3 output is a transcode for compatibility, not a quality gain.

## 📄 License

MIT — see [LICENSE](LICENSE).

*© 2026 d3khan. Built with Tauri, Rust, yt-dlp and ytmusicapi.*