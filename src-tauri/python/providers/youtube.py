"""YouTube / YouTube Music: direct links, search, playlists.

Single video URLs use FULL extraction (extract_flat returns a stub for
music.youtube.com watch pages). Search and playlists stay flat for speed.
"""
import os
import re
import sys
import yt_dlp

from .base import Provider, make_track

FLAT = {"quiet": True, "no_warnings": True, "extract_flat": True,
        "skip_download": True, "socket_timeout": 30, "retries": 3, "force_ipv4": True}

FULL = {"quiet": True, "no_warnings": True, "skip_download": True,
        "noplaylist": True, "socket_timeout": 30, "retries": 3, "force_ipv4": True}


def _vid(url):
    m = re.search(r"(?:v=|youtu\.be/|/shorts/|/embed/)([A-Za-z0-9_-]{11})", url or "")
    return m.group(1) if m else ""


def _clean_artist(name):
    n = (name or "").strip()
    if n.endswith(" - Topic"):
        n = n[:-8].strip()
    return n


def _thumb(v, vid):
    ts = v.get("thumbnails") or []
    if isinstance(ts, list) and ts:
        u = (ts[-1] or {}).get("url")
        if u:
            return u
    return "https://i.ytimg.com/vi/%s/hqdefault.jpg" % vid if vid else None


def _entry(v, i=None, playlist=None, url=None, playlist_cover=None):
    vid = v.get("id") or ""
    dur = v.get("duration") or 0
    artist = _clean_artist(v.get("uploader") or v.get("channel")
                           or v.get("creator") or v.get("artist")
                           or v.get("uploader_id") or "")
    return make_track(
        id="https://www.youtube.com/watch?v=%s" % vid,
        title=v.get("title") or v.get("fulltitle") or "",
        artists=[artist or "YouTube"],
        cover_url=_thumb(v, vid),
        duration_ms=int(float(dur) * 1000),
        track_number=(i + 1) if i is not None else None,
        folder_name=playlist,
        playlist_url=url,
        source_kind="direct",
        playlist_cover_url=playlist_cover if playlist else None,
    )


def _ytm_meta(vid):
    """Fallback / enrichment straight from the YouTube Music catalogue."""
    if not vid:
        return None
    try:
        from ytmusicapi import YTMusic
        details = (YTMusic().get_song(vid) or {}).get("videoDetails") or {}
        title = details.get("title")
        if not title:
            return None
        thumbs = (details.get("thumbnail") or {}).get("thumbnails") or []
        cover = thumbs[-1].get("url") if thumbs else None
        secs = int(details.get("lengthSeconds") or 0)
        return make_track(
            id="https://www.youtube.com/watch?v=%s" % vid,
            title=title,
            artists=[_clean_artist(details.get("author")) or "YouTube"],
            cover_url=cover or "https://i.ytimg.com/vi/%s/hqdefault.jpg" % vid,
            duration_ms=secs * 1000,
            source_kind="direct",
        )
    except Exception:
        return None


def _find_node():
    """Locate the bundled Node runtime (dev tree or frozen sidecar)."""
    import os, sys
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(os.path.dirname(here))
    try:
        arch = os.uname().machine
    except Exception:
        arch = "x86_64"
    if sys.platform == "win32":
        names = ["daver-node-x86_64-pc-windows-msvc.exe", "daver-node.exe", "node.exe"]
    else:
        names = ["daver-node-%s-unknown-linux-gnu" % arch, "daver-node"]
    exe_dir = os.path.dirname(os.path.abspath(sys.executable))
    roots = [os.path.join(root, "binaries"),
             os.path.join(os.getcwd(), "src-tauri", "binaries"),
             exe_dir, os.path.join(exe_dir, "binaries")]
    for r in roots:
        for n in names:
            p = os.path.join(r, n)
            if os.path.isfile(p) and os.access(p, os.X_OK):
                return p
    return None


def _detect_browser():
    """First installed browser with a cookie DB. Used when config says "auto",
    so a released build works on any user's machine, not just the dev's."""
    import glob
    home = os.path.expanduser("~")
    cands = [
        ("chrome",   os.path.join(home, ".config", "google-chrome", "*", "Cookies")),
        ("chromium", os.path.join(home, ".config", "chromium", "*", "Cookies")),
        ("brave",    os.path.join(home, ".config", "BraveSoftware", "Brave-Browser", "*", "Cookies")),
        ("edge",     os.path.join(home, ".config", "microsoft-edge", "*", "Cookies")),
        ("firefox",  os.path.join(home, ".mozilla", "firefox", "*", "cookies.sqlite")),
        ("firefox",  os.path.join(home, "snap", "firefox", "common", ".mozilla", "firefox", "*", "cookies.sqlite")),
    ]
    for name, pat in cands:
        for hit in glob.glob(pat):
            return name, (os.path.dirname(hit) if name == "firefox" else None)
    return None, None


def runtime_opts():
    """Point yt-dlp at the bundled Node (EJS) and the PO-token server.

    js_runtimes must be a dict {runtime: {config}} — never the raw CLI list.
    """
    import os
    opts = {}
    node = _find_node()
    if node:
        opts["js_runtimes"] = {"node": {"path": node}}
    # Optional: share a real browser session (this is what makes
    # "watch a video in your browser" actually count) and back off on 429.
    br = os.environ.get("D3KHAN_COOKIES_BROWSER")
    if br:
        opts["cookiesfrombrowser"] = (br, None, None, None)
    cf = os.environ.get("D3KHAN_COOKIES")
    if cf and os.path.isfile(cf):
        opts["cookiefile"] = cf
    opts.setdefault("retry_sleep_functions", {"http": lambda n: min(30, 2 ** n)})

    # Persistent cookie source chosen by fix_auth.sh — this is what actually
    # defeats "Sign in to confirm you're not a bot".
    try:
        import json
        cfgp = os.path.join(os.path.expanduser("~"), ".config",
                            "daver", "cookies.json")
        if os.path.isfile(cfgp):
            with open(cfgp) as fh:
                cc = json.load(fh)
            _b = cc.get("browser")
            if _b == "auto":
                _b, _p = _detect_browser()
                _b = _b or "auto"
            else:
                _p = cc.get("profile")
            if _b:
                opts["cookiesfrombrowser"] = (_b, _p, None, None)
            if cc.get("cookiefile") and os.path.isfile(cc["cookiefile"]):
                opts["cookiefile"] = cc["cookiefile"]
    except Exception:
        pass

    # Persistent cookie source chosen by fix_auth.sh — this is what actually
    # defeats "Sign in to confirm you're not a bot".
    try:
        import json
        cfgp = os.path.join(os.path.expanduser("~"), ".config",
                            "daver", "cookies.json")
        if os.path.isfile(cfgp):
            with open(cfgp) as fh:
                cc = json.load(fh)
            _b = cc.get("browser")
            if _b == "auto":
                _b, _p = _detect_browser()
            else:
                _p = cc.get("profile")
            if _b:
                opts["cookiesfrombrowser"] = (_b, _p, None, None)
            if cc.get("cookiefile") and os.path.isfile(cc["cookiefile"]):
                opts["cookiefile"] = cc["cookiefile"]
    except Exception:
        pass

    url = os.environ.get("YTDLP_POT_URL")
    if url:
        ea = opts.setdefault("extractor_args", {})
        ea.setdefault("youtubepot-bgutilhttp", {"base_url": [url]})

    # Phase 2 (v0.3.5): use webpo extractor for PO tokens — can work without cookies.
    ea = opts.setdefault("extractor_args", {})
    ea.setdefault("youtube", {}).setdefault("po_token", ["webpo"])
    return opts


def search(query: str, limit: int = 20):
    opts = dict(FLAT, noplaylist=True)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info("ytsearch%d:%s" % (limit, query), download=False)
    return [_entry(v) for v in ((info or {}).get("entries") or []) if v and v.get("id")]


def playlist(url: str):
    opts = dict(FLAT, yes_playlist=True, ignoreerrors=True,
                extractor_args={"youtubetab": {"skip": ["webpage"]}})
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    name = (info or {}).get("title") or "YouTube Playlist"
    entries = [v for v in ((info or {}).get("entries") or []) if v and v.get("id")]
    thumbs = (info or {}).get("thumbnails") or []
    pl_cover = thumbs[-1].get("url") if thumbs and isinstance(thumbs[-1], dict) else None
    if not pl_cover and entries:
        pl_cover = _thumb(entries[0], entries[0].get("id") or "")
    return name, [_entry(v, i, name, url, playlist_cover=pl_cover) for i, v in enumerate(entries)]


def single(url: str):
    vid = _vid(url)
    watch = "https://www.youtube.com/watch?v=%s" % vid if vid else url
    info = None
    try:
        with yt_dlp.YoutubeDL(dict(FULL)) as ydl:
            info = ydl.extract_info(watch, download=False)
    except Exception:
        info = None
    if info and info.get("entries"):
        info = next((e for e in info["entries"] if e), None)

    if not info or not info.get("title"):
        meta = _ytm_meta(vid)
        if meta:
            return [meta]
        if not info:
            return []

    track = _entry(info)
    if (not track.get("title")) or (track.get("artists") == ["YouTube"]):
        meta = _ytm_meta(vid or info.get("id") or "")
        if meta:
            return [meta]
    return [track]


def formats(url: str):
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 15, "retries": 2,
            "extractor_retries": 1, "force_ipv4": True}
    try:
        opts.update(runtime_opts())
    except Exception:
        pass
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


def fast_formats(url: str):
    """Fast format extraction without PO token server — for size probing only."""
    opts = {"quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 8, "retries": 1,
            "extractor_retries": 1, "force_ipv4": True}
    with yt_dlp.YoutubeDL(opts) as ydl:
        return ydl.extract_info(url, download=False)


class YouTube(Provider):
    name = "youtube"
    hosts = ("youtube.com", "youtu.be", "music.youtube.com")
    role = "direct"

    def tracks(self, url):
        if "list=" in url and "watch" not in url:
            return playlist(url)[1]
        return single(url)


PROVIDER = YouTube()
