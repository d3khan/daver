"""Sidecar entry point for searching."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from core import formats
from core.events import fail, success, warn
from providers import resolve_input, resolve_download_target, youtube, ytmusic, spotify

try:
    import search_cache
    search_cache.install()
except Exception:
    pass

def cmd_search(query, limit=20, mode="audio"):
    try:
        tracks = ytmusic.search(query, limit=limit, mode=mode) or youtube.search(query, limit)
        if tracks:
            success(tracks=tracks)
        else:
            fail("No results found for that input.")
    except Exception as e:
        fail(e)


def cmd_playlist(url):
    try:
        name, tracks = youtube.playlist(url)
        success(playlist_name=name, tracks=tracks)
    except Exception as e:
        fail(e)


def _preview_url_fast(target, mode):
    """Fast preview extraction without PO token server."""
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 8, "retries": 1, "force_ipv4": True}
    if mode == "video":
        # Combined formats first (video+audio in one stream), then any format
        opts["format"] = "best[vcodec!=none][acodec!=none]/best[vcodec!=none]/best"
    else:
        opts["format"] = "bestaudio[acodec!=none]/bestaudio/best"
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(target, download=False)
    if not info:
        return None, None
    url = info.get("url")
    if not url and info.get("requested_formats"):
        url = info["requested_formats"][-1].get("url")
    return url, info.get("duration")


def _is_yt_url(u):
    return any(h in (u or "") for h in ("youtube.com", "youtu.be", "music.youtube.com"))


def cmd_preview(query, song="", artist="", mode="audio", duration_s=None):
    """Resolve the download target and return direct low-quality stream URLs
    for both audio and video preview (no download)."""
    try:
        import concurrent.futures

        # Honor the requested preview mode: a video preview must resolve the
        # official music video target, not an audio-only result / Art Track.
        resolve_mode = mode
        target, _ = resolve_download_target(query, song, artist, resolve_mode, duration_s)

        # Try fast extraction first (no PO token server)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            audio_future = executor.submit(_preview_url_fast, target, "audio")
            video_future = executor.submit(_preview_url_fast, target, "video")
            try:
                audio_url, dur = audio_future.result(timeout=10)
                video_url, _ = video_future.result(timeout=10)
            except concurrent.futures.TimeoutError:
                # Fast extraction timed out, try with PO token server
                audio_future = executor.submit(_preview_url_with_pot, target, "audio")
                video_future = executor.submit(_preview_url_with_pot, target, "video")
                audio_url, dur = audio_future.result(timeout=20)
                video_url, _ = video_future.result(timeout=20)
        
        if not audio_url and not video_url:
            fail("No preview stream found for that target.")
            return
        success(audio_url=audio_url, video_url=video_url, duration_s=dur,
                target=target)
    except Exception as e:
        fail(e)


def cmd_preview_file(query, song="", artist="", mode="audio", duration_s=None, out_dir=None):
    """Download preview content to a local file and return its path.
    Merges video+audio with FFmpeg for video previews (bypasses CORS on
    googlevideo.com URLs and works with DASH-separated streams)."""
    try:
        import tempfile
        import glob
        import yt_dlp
        from core import ffmpeg

        # Resolve with the requested mode so video previews target the
        # official music video instead of an audio-only track.
        target, is_direct = resolve_download_target(query, song, artist, mode, duration_s)

        if mode == "video" and is_direct and _is_yt_url(target):
            # A direct YouTube link may be an Art Track (audio-only upload),
            # which would render as a static image in video preview. If the
            # target has no video formats, look up the official music video
            # by metadata instead.
            try:
                info = youtube.fast_formats(target)
                fmts = (info or {}).get("formats") or []
                has_video = any((f.get("vcodec") or "none") != "none" and f.get("height") for f in fmts)
                if not has_video:
                    human = ("%s %s" % (artist, song)).strip() or query
                    vid = ytmusic.find_video_id(human, artist, song, duration_s, kind="videos")
                    if vid:
                        target = "https://www.youtube.com/watch?v=%s" % vid
            except Exception:
                pass

        if not out_dir:
            out_dir = tempfile.mkdtemp(prefix="daver_preview_")
        os.makedirs(out_dir, exist_ok=True)

        out_tmpl = os.path.join(out_dir, "preview.%(ext)s")

        if mode == "video":
            # Prefer a combined video+audio stream first — picking a video-only
            # "stream" here can land on an Art Track with a still image.
            fmt = (
                "best[vcodec!=none][acodec!=none][height<=360]/"
                "best[vcodec!=none][acodec!=none]/"
                "bv*[height<=360]+ba/"
                "best"
            )
        else:
            fmt = "bestaudio[acodec!=none]/bestaudio/best"

        opts = {"quiet": True, "no_warnings": True, "noplaylist": True,
                "socket_timeout": 20, "retries": 2, "force_ipv4": True,
                "format": fmt, "outtmpl": out_tmpl,
                "merge_output_format": "mp4",
                "overwrites": True}
        try:
            opts.update(youtube.runtime_opts())
        except Exception:
            pass

        # The bv+ba merge fallback needs FFmpeg on hand.
        try:
            ff = ffmpeg.find_bundled()
            if ff:
                staged = ffmpeg.prepare(ff)
                if staged:
                    opts["ffmpeg_location"] = staged
        except Exception:
            pass

        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target, download=True)
            dur = info.get("duration") if info else None

        files = glob.glob(os.path.join(out_dir, "preview.*"))
        if not files:
            fail("Preview download produced no file.")
            return
        out_path = files[0]
        success(file_path=out_path, mode=mode, duration_s=dur, target=target)
    except Exception as e:
        fail(e)


def _norm_vcodec(c):
    c = (c or "").lower()
    if c.startswith(("avc1", "h264")): return "avc1"
    if c.startswith("av01"):           return "av01"
    if c.startswith(("vp09", "vp9")):  return "vp9"
    if c.startswith(("hev1", "hvc1")): return "hevc"
    return c.split(".")[0] or "unknown"


def _norm_acodec(c):
    c = (c or "").lower()
    if c.startswith("mp4a"):   return "aac"
    if c.startswith("opus"):   return "opus"
    if c.startswith("vorbis"): return "vorbis"
    if c.startswith("ec-3"):   return "eac3"
    if c.startswith("ac-3"):   return "ac3"
    return c.split(".")[0] or "unknown"


def _size_of(f, duration):
    """(bytes, kind) — kind is exact | estimate | unknown. Never guesses blindly."""
    if not f:
        return 0, "unknown"
    sz = f.get("filesize") or f.get("filesize_approx")
    if sz:
        return int(sz), "exact"
    br = f.get("vbr") or f.get("tbr") or f.get("abr")
    if br and duration:
        return int(br * 1000 / 8 * duration), "estimate"
    return 0, "unknown"


def _better_size(f, duration):
    return _size_of(f, duration)[0]


def _combine(v_bytes, v_kind, a_bytes, a_kind):
    """Video total. If the video stream is unknown, the total is unknown —
    we must never present the audio size as the size of a video file."""
    if v_kind == "unknown":
        return 0, "unknown"
    kind = "exact" if (v_kind == "exact" and a_kind in ("exact", "unknown")) else "estimate"
    return v_bytes + a_bytes, kind


def _extract_info(url, fast=False, allow_full_fallback=True):
    """Extract video info, falling back from the fast path to full extraction.

    Fast extraction is fragile (PO-token / restriction dependent): if it
    errors or yields no formats, retry with the full extraction. Only fail
    when both paths produce nothing usable. With allow_full_fallback=False (the
    bulk "rest" phase) a fast probe that yields nothing is left empty instead of
    paying for a full extraction just to learn it has no useful qualities.
    """
    if fast:
        try:
            info = youtube.fast_formats(url)
        except Exception:
            info = None
        if not info or not (info.get("formats") or []):
            if not allow_full_fallback:
                return info or {}
            info = youtube.formats(url)
        return info
    return youtube.formats(url)


def _build_qualities(info, quality="best"):
    """Shared format-row builder for single and batch probes."""
    dur  = info.get("duration") or 0
    fmts = info.get("formats") or []
    cap  = formats.height_cap(quality)

    audios = [f for f in fmts
              if f.get("vcodec") in (None, "none")
              and (f.get("acodec") or "none") != "none"]
    m4a  = [f for f in audios if f.get("ext") == "m4a"]
    pool = m4a or audios
    best_audio = max(pool, key=lambda x: x.get("abr") or x.get("tbr") or 0) if pool else None
    a_bytes, a_kind = _size_of(best_audio, dur)

    best_by_height = {}
    audio_rows, seen_audio = [], set()
    codecs_seen, excluded = set(), set()
    unknown_rows = 0

    for f in fmts:
        h   = f.get("height")
        vc  = f.get("vcodec")
        ac  = f.get("acodec")
        ext = f.get("ext")

        if vc not in (None, "none") and h:
            codec = _norm_vcodec(vc)
            codecs_seen.add(codec)
            # Do not discard non-AVC codecs. Prefer AVC when ranking, but keep
            # VP9/AV1 rows so a video that only offers them never yields an
            # empty video list (which forced the UI "size unknown" fallback).
            if codec != "avc1":
                excluded.add(codec)
            w = f.get("width") or 0
            if min(h, w or h) > cap:
                continue
            v_bytes, v_kind = _size_of(f, dur)
            total, kind = _combine(v_bytes, v_kind, a_bytes, a_kind)
            if kind == "unknown":
                unknown_rows += 1
            avc_rank = 1 if codec == "avc1" else 0
            rank = (avc_rank, f.get("fps") or 0, v_bytes)
            cur  = best_by_height.get(h)
            if cur is None or rank > cur[0]:
                best_by_height[h] = (rank, {
                    "type": "video", "height": h, "fps": f.get("fps"),
                    "vcodec": codec, "ext": ext,
                    "size_bytes": total, "size_kind": kind,
                })

        elif ac not in (None, "none") and vc in (None, "none") and ext in ("m4a", "mp4", "webm", "ogg", "opus"):
            codec = _norm_acodec(ac)
            abr   = int(f.get("abr") or f.get("tbr") or 0)
            key   = (abr, codec)
            if key in seen_audio:
                continue
            seen_audio.add(key)
            b, k = _size_of(f, dur)
            audio_rows.append({
                "type": "audio", "height": 0, "abr": abr,
                "acodec": codec, "ext": ext,
                "size_bytes": b, "size_kind": k,
            })

    video_rows = [v[1] for v in best_by_height.values()]
    video_rows.sort(key=lambda r: r["height"], reverse=True)
    audio_rows.sort(key=lambda r: r["abr"], reverse=True)

    # Never hand the UI an empty audio list when video tiers exist —
    # emit one audio row with unknown size so the dropdown stays usable.
    if not audio_rows and video_rows:
        audio_rows.append({
            "type": "audio", "height": 0, "abr": 0,
            "acodec": "unknown", "ext": "",
            "size_bytes": 0, "size_kind": "unknown",
        })

    if unknown_rows:
        warn("%d video tier(s) have no size data — marked unknown, not guessed" % unknown_rows)

    best_v = video_rows[0] if video_rows else None
    return {
        "title": info.get("title"),
        "duration_s": dur,
        "estimated_bytes": (best_v["size_bytes"] if best_v else a_bytes),
        "codecs_seen": sorted(codecs_seen),
        "excluded_codecs": sorted(excluded),
        "unknown_size_rows": unknown_rows,
        "qualities": audio_rows + video_rows,
    }


def cmd_formats(url, quality="best", fast=False):
    try:
        info = _extract_info(url, fast)
        success(**_build_qualities(info, quality))
    except Exception as e:
        fail(e)


def _row_matches_needed(row, needed):
    """Type-aware needed-quality check. `needed` is a set of numbers that are
    heights (video) or bitrates (audio) for the current media mode, so a video
    row is never kept just because an audio bitrate happens to collide."""
    if not needed:
        return True
    if row.get("type") == "video":
        return row.get("height") in needed
    return row.get("abr") in needed


def _classify_err(err):
    """(terminal, reason) for a probe exception. Only clearly-dead failures are
    terminal; transient network/timeout errors stay retryable."""
    s = str(err).lower()
    if ("sign in" in s or "login_required" in s or "not a bot" in s
            or "confirm you" in s or "age-restricted" in s or "age restricted" in s
            or "po token" in s or "pot token" in s):
        return True, "sign_in_required"
    if ("unsupported url" in s or "not a valid url" in s or "is not a valid url" in s
            or "no such" in s or "unknown scheme" in s or "unable to extract" in s):
        return True, "unsupported"
    return False, "probe_failed"


def cmd_formats_batch(urls_json, quality="best", fast=False, budget_s=240,
                      needed_qualities_json=None, fallback_mode="full"):
    """Probe many URLs in a single sidecar process.

    Returns {"results": {url: {"qualities": [...], "terminal": bool,
    "reason": str|None}}}. A terminal result tells the UI to stop retrying the
    target for this batch: it has no formats, is restricted, or has none of the
    needed qualities. Non-terminal empty results remain retryable.

    Uses a bounded pool of daemon worker threads instead of a ThreadPoolExecutor
    context manager: the executor's __exit__ waits for every worker even after
    the deadline, which can hang the sidecar far past its budget. Daemon threads
    let the process exit at the deadline and abandon stuck extractions.
    """
    import json as _json
    import time
    import queue
    import threading
    try:
        urls = [u for u in _json.loads(urls_json) if u]
    except Exception:
        urls = []
    try:
        needed = set(int(x) for x in _json.loads(needed_qualities_json)) if needed_qualities_json else set()
    except Exception:
        needed = set()
    allow_full = (fallback_mode != "fast-only")
    results = {}
    if not urls:
        success(results={})
        return

    deadline = time.monotonic() + budget_s

    def _probe(url):
        if time.monotonic() >= deadline:
            raise RuntimeError("batch time budget exceeded")
        info = _extract_info(url, fast, allow_full_fallback=allow_full)
        return _build_qualities(info, quality)["qualities"]

    task_q = queue.Queue()
    res_q = queue.Queue()

    def worker():
        while True:
            u = task_q.get()
            if u is None:
                return
            try:
                res_q.put((u, _probe(u), None))
            except Exception as e:
                res_q.put((u, None, e))

    for _ in range(max(1, min(4, len(urls)))):
        threading.Thread(target=worker, daemon=True).start()
    for u in urls:
        task_q.put(u)

    pending = set(urls)
    while pending and time.monotonic() < deadline:
        try:
            u, rows, err = res_q.get(timeout=0.25)
        except queue.Empty:
            continue
        pending.discard(u)
        if err is not None:
            terminal, reason = _classify_err(err)
            results[u] = {"qualities": [], "terminal": terminal, "reason": reason, "error": str(err)}
            continue
        rows = rows or []
        if not rows:
            results[u] = {"qualities": [], "terminal": True, "reason": "no_formats"}
            continue
        if needed and not any(_row_matches_needed(r, needed) for r in rows):
            # None of the qualities this bulk job needs — stop probing it.
            results[u] = {"qualities": [], "terminal": True, "reason": "no_needed_quality"}
            continue
        # Keep the full (mode-agnostic) row set when any row matches, so
        # switching media mode later does not strand a half-filtered cache.
        results[u] = {"qualities": rows, "terminal": False, "reason": None}

    for u in pending:
        results[u] = {"qualities": [], "terminal": False, "reason": "budget",
                      "error": "batch time budget exceeded"}
    success(results=results)
    sys.stdout.flush()


def _formats_bounded(url, quality="best", seconds=25, fast=False):
    """Always emit a result or a failure within `seconds` so the UI never hangs."""
    import threading
    done = threading.Event()
    def work():
        try:
            cmd_formats(url, quality, fast=fast)
        except Exception as e:
            fail(e)
        finally:
            done.set()
    threading.Thread(target=work, daemon=True).start()
    if not done.wait(seconds):
        fail("size probe timed out after %ss (YouTube slow or rate-limited)" % seconds)
    # Normal exit path: the JSON result is already flushed by emit();
    # os._exit() here could kill the sidecar before stdout is drained.
    try:
        sys.stdout.flush()
    except Exception:
        pass


def main():
    a = sys.argv[1:]
    if not a:
        print("Usage: searcher --search <query> [limit] [mode] | --resolve <input> [mode] [limit] | --playlist <url> | --formats <url> [quality] | --preview <query> [song] [artist] [mode] [duration_s]")
        return
    if a[0] == "--resolve":
        try:
            success(tracks=resolve_input(a[1] if len(a) > 1 else "",
                                         a[2] if len(a) > 2 else "audio",
                                         int(a[3]) if len(a) > 3 else 20))
        except Exception as e:
            fail(e)
    elif a[0] == "--search":
        cmd_search(a[1] if len(a) > 1 else "",
                   int(a[2]) if len(a) > 2 else 20,
                   a[3] if len(a) > 3 else "audio")
    elif a[0] == "--playlist":
        cmd_playlist(a[1] if len(a) > 1 else "")
    elif a[0] == "--formats":
        _formats_bounded(a[1] if len(a) > 1 else "", a[2] if len(a) > 2 else "best")
    elif a[0] == "--formats-fast":
        _formats_bounded(a[1] if len(a) > 1 else "", a[2] if len(a) > 2 else "best", fast=True)
    elif a[0] == "--formats-batch":
        cmd_formats_batch(a[1] if len(a) > 1 else "[]",
                          a[2] if len(a) > 2 else "best",
                          len(a) > 3 and a[3] == "fast",
                          needed_qualities_json=a[4] if len(a) > 4 else None,
                          fallback_mode=a[5] if len(a) > 5 else "full")
    elif a[0] == "--target":
        try:
            ds = float(a[5]) if len(a) > 5 and a[5] else None
            target, is_direct = resolve_download_target(a[1] if len(a) > 1 else "", a[2] if len(a) > 2 else "", a[3] if len(a) > 3 else "", a[4] if len(a) > 4 else "audio", ds)
            success(target=target, is_direct=is_direct)
        except Exception as e:
            fail(e)
    elif a[0] == "--preview":
        ds = None
        try:
            ds = float(a[5]) if len(a) > 5 and a[5] else None
        except Exception:
            ds = None
        cmd_preview(a[1] if len(a) > 1 else "",
                    a[2] if len(a) > 2 else "",
                    a[3] if len(a) > 3 else "",
                    a[4] if len(a) > 4 else "audio",
                    ds)
    elif a[0] == "--preview-file":
        ds = None
        try:
            ds = float(a[5]) if len(a) > 5 and a[5] else None
        except Exception:
            ds = None
        cmd_preview_file(a[1] if len(a) > 1 else "",
                         a[2] if len(a) > 2 else "",
                         a[3] if len(a) > 3 else "",
                         a[4] if len(a) > 4 else "audio",
                         ds,
                         a[6] if len(a) > 6 else None)

if __name__ == "__main__":
    main()
