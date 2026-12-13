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


VIDEO_PREVIEW_FORMAT = "22/18/37/38/597/598/599/600/43/34/35/44/45/46/5/6/13/17/best[vcodec!=none][acodec!=none]/bestaudio"
AUDIO_PREVIEW_FORMAT = "139/140/249/250/251/233/234/599/600/bestaudio"

def _preview_url_fast(target, mode):
    """Fast preview extraction without PO token server."""
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 8, "retries": 1, "force_ipv4": True}
    opts["format"] = VIDEO_PREVIEW_FORMAT if mode == "video" else AUDIO_PREVIEW_FORMAT
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target, download=False)
    except Exception:
        return None, None
    if not info:
        return None, None
    url = info.get("url")
    if not url and info.get("requested_formats"):
        url = info["requested_formats"][-1].get("url")
    return url, info.get("duration")


def _preview_url_with_pot(target, mode):
    """Fallback preview extraction with PO token server."""
    import yt_dlp
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 10, "retries": 1, "force_ipv4": True}
    opts["format"] = VIDEO_PREVIEW_FORMAT if mode == "video" else AUDIO_PREVIEW_FORMAT
    try:
        opts.update(youtube.runtime_opts())
    except Exception:
        pass
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(target, download=False)
    except Exception:
        return None, None
    if not info:
        return None, None
    url = info.get("url")
    if not url and info.get("requested_formats"):
        url = info["requested_formats"][-1].get("url")
    return url, info.get("duration")


def cmd_preview(query, song="", artist="", mode="audio", duration_s=None):
    """Resolve the download target and return direct low-quality stream URLs
    for both audio and video preview (no download)."""
    try:
        target, _ = resolve_download_target(query, song, artist, "audio", duration_s)
        import concurrent.futures

        def _safe(fn, *a):
            try:
                return fn(*a)
            except Exception:
                return None, None

        def _mode_with_fallback(target, mode):
            """Try fast extraction, then PO-token extraction, per mode independently."""
            r = _safe(_preview_url_fast, target, mode)
            if r and r[0]:
                return r
            return _safe(_preview_url_with_pot, target, mode)

        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
            audio_future = executor.submit(_mode_with_fallback, target, "audio")
            video_future = executor.submit(_mode_with_fallback, target, "video")
            try:
                audio_url, dur = audio_future.result(timeout=30)
            except concurrent.futures.TimeoutError:
                audio_url, dur = None, None
            try:
                video_url, _ = video_future.result(timeout=30)
            except concurrent.futures.TimeoutError:
                video_url = None

        if not audio_url and not video_url:
            fail("No preview stream found for that target.")
            return
        success(audio_url=audio_url, video_url=video_url, duration_s=dur,
                target=target)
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


def cmd_formats(url, quality="best", fast=False):
    try:
        info = youtube.fast_formats(url) if fast else youtube.formats(url)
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
                if codec != "avc1":
                    excluded.add(codec)
                    continue
                w = f.get("width") or 0
                if min(h, w or h) > cap:
                    continue
                v_bytes, v_kind = _size_of(f, dur)
                total, kind = _combine(v_bytes, v_kind, a_bytes, a_kind)
                if kind == "unknown":
                    unknown_rows += 1
                rank = (f.get("fps") or 0, v_bytes)
                cur  = best_by_height.get(h)
                if cur is None or rank > cur[0]:
                    best_by_height[h] = (rank, {
                        "type": "video", "height": h, "fps": f.get("fps"),
                        "vcodec": codec, "ext": ext,
                        "size_bytes": total, "size_kind": kind,
                    })

            elif ac not in (None, "none") and vc in (None, "none") and ext in ("m4a", "webm"):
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

        if unknown_rows:
            warn("%d video tier(s) have no size data — marked unknown, not guessed" % unknown_rows)

        best_v = video_rows[0] if video_rows else None
        success(title=info.get("title"), duration_s=dur,
                estimated_bytes=(best_v["size_bytes"] if best_v else a_bytes),
                codecs_seen=sorted(codecs_seen),
                excluded_codecs=sorted(excluded),
                unknown_size_rows=unknown_rows,
                qualities=audio_rows + video_rows)
    except Exception as e:
        fail(e)


def _formats_bounded(url, quality="best", seconds=15, fast=False):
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
    try:
        sys.stdout.flush()
    except Exception:
        pass
    os._exit(0)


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

if __name__ == "__main__":
    main()
