"""Provider registry. Explicit imports so PyInstaller bundles every module."""
from .base import Provider, make_track, build_search_query
from . import youtube, ytmusic, spotify

REGISTRY = [ytmusic.PROVIDER, youtube.PROVIDER, spotify.PROVIDER]
DEFAULT_LIMIT = 20

def _normalise(u):
    u = (u or "").strip()
    if u.startswith("spotify:"):
        p = u.split(":")
        if len(p) >= 3:
            return "https://open.spotify.com/%s/%s" % (p[1], p[2])
    return u

def find(url):
    for p in REGISTRY:
        if p.matches(url):
            return p
    return None

def split_envelope(text):
    """UI transport: 'daver:video:<query>'. Stripped here — YouTube gets the raw query."""
    t = text or ""
    if t.startswith("daver:"):
        mode, _, q = t[6:].partition(":")
        if mode in ("audio", "video"):
            return q, mode, True
    return t, "audio", False

def resolve_input(url, mode="audio", limit=DEFAULT_LIMIT):
    raw, env_mode, had_env = split_envelope(url)
    if had_env:
        mode = env_mode
    u = _normalise(raw)
    p = find(u)
    if p is not None:
        return p.tracks(u)
    # plain text -> catalogue filter by mode, query string untouched
    try:
        limit = int(limit)
    except Exception:
        limit = DEFAULT_LIMIT
    tracks = ytmusic.search(u, limit=limit, mode=mode)
    if not tracks:
        tracks = youtube.search(u, limit)
    return tracks

def resolve_download_target(query, song, artist, media_mode, duration_s=None):
    """Returns (target, is_direct_url).

    Direct URLs are returned as-is (never append artist to a URL). For text /
    catalogue lookups the query is built with build_search_query so the artist
    disambiguates titles, and find_video_id then scores candidates by artist.
    """
    q = _normalise((query or "").strip())
    p = find(q)
    if p is not None and getattr(p, "role", "") == "direct":
        return q, True
    human = build_search_query(song, artist) or q
    kind = "videos" if media_mode == "video" else "songs"
    vid = ytmusic.find_video_id(human, artist, song, duration_s, kind=kind)
    if vid:
        return "https://www.youtube.com/watch?v=%s" % vid, True
    return human, False
