"""YouTube Music catalogue: filter='songs' (studio) or 'videos' (official MVs),
plus album (browse/MPRE...) and playlist (playlist?list=...) links."""
import os, re, sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from core.events import warn
from .base import Provider, make_track, score_candidate

try:
    from ytmusicapi import YTMusic
    AVAILABLE = True
except Exception as e:
    warn("ytmusicapi not available: %s" % e)
    AVAILABLE = False

_YTM = None
def _ytm():
    """Singleton YTMusic client — one session per sidecar process."""
    global _YTM
    if _YTM is None:
        _YTM = YTMusic()
    return _YTM

BAD_WORDS = ("live", "remix", "cover", "sped up", "slowed", "instrumental")

def _thumbs(r):
    t = r.get("thumbnails") or []
    return t[-1].get("url") if t else None

def search(query, limit=20, mode="audio"):
    if not AVAILABLE or not query:
        return []
    filt = "videos" if mode == "video" else "songs"
    try:
        res = _ytm().search(query, filter=filt, limit=limit)
    except Exception as e:
        warn("ytmusic search failed: %s" % e)
        return []
    want = "MUSIC_VIDEO_TYPE_ATV" if mode == "audio" else "MUSIC_VIDEO_TYPE_OMV"
    res = sorted(res or [], key=lambda r: 0 if r.get("videoType") == want else 1)
    if not res:
        warn("ytmusic filter=%s returned nothing — falling back to YouTube" % filt)
    out = []
    for r in res or []:
        vid = r.get("videoId")
        if not vid:
            continue
        artists = [a.get("name", "") for a in (r.get("artists") or []) if a.get("name")]
        out.append(make_track(
            id="https://www.youtube.com/watch?v=%s" % vid,
            title=r.get("title") or "",
            artists=artists or ["YouTube Music"],
            cover_url=_thumbs(r),
            duration_ms=int((r.get("duration_seconds") or 0) * 1000),
            source_kind="ytmusic"))
        if len(out) >= limit:
            break
    return out

def find_video_id(query, artist="", song="", duration_s=None, kind="songs"):
    if not AVAILABLE or not query:
        return None
    try:
        res = _ytm().search(query, filter=kind, limit=10)
    except Exception as e:
        warn("ytmusic lookup failed: %s" % e)
        return None
    if not res:
        return None
    want = "MUSIC_VIDEO_TYPE_OMV" if kind == "videos" else "MUSIC_VIDEO_TYPE_ATV"
    def score(r):
        # Shared title/artist scorer first (prefers the intended artist when a
        # title is ambiguous), then the catalogue-specific bonuses.
        s = 4 if r.get("videoType") == want else 0
        s += score_candidate(r, song, artist)
        title = (r.get("title") or "").lower()
        if any(w in title for w in BAD_WORDS): s -= 3
        ds = r.get("duration_seconds")
        if duration_s and ds and abs(ds - duration_s) <= 3: s += 2
        return s
    best = max(res, key=score)
    return best.get("videoId")


def _album_tracks(data, page_url, folder):
    collection_cover = _thumbs(data)
    out = []
    for i, t in enumerate(data.get("tracks") or []):
        vid = t.get("videoId")
        title = t.get("title") or ""
        artists = [a.get("name", "") for a in (t.get("artists") or []) if a.get("name")]
        track_id = "https://www.youtube.com/watch?v=%s" % vid if vid else title
        out.append(make_track(
            id=track_id,
            title=title,
            artists=artists or ["YouTube Music"],
            cover_url=_thumbs(t) or collection_cover,
            duration_ms=int((t.get("duration_seconds") or 0) * 1000),
            track_number=i + 1,
            folder_name=folder,
            playlist_url=page_url,
            album=folder,
            source_kind="ytmusic",
            playlist_cover_url=collection_cover))
    return out


def album(browse_id):
    """music.youtube.com/browse/MPRE... links."""
    if not AVAILABLE or not browse_id:
        return []
    page_url = "https://music.youtube.com/browse/%s" % browse_id
    try:
        data = _ytm().get_album(browse_id) or {}
    except Exception as e:
        warn("ytmusic album failed for %s: %s" % (browse_id, e))
        return []
    name = data.get("title") or "YouTube Music Album"
    return _album_tracks(data, page_url, name)


def playlist(playlist_id, limit=None):
    """music.youtube.com/playlist?list=... links."""
    if not AVAILABLE or not playlist_id:
        return []
    page_url = "https://music.youtube.com/playlist?list=%s" % playlist_id
    try:
        data = _ytm().get_playlist(playlist_id, limit=limit) or {}
    except Exception as e:
        warn("ytmusic playlist failed for %s: %s" % (playlist_id, e))
        return []
    name = data.get("title") or "YouTube Music Playlist"
    return _album_tracks(data, page_url, name)


class YTMusicProvider(Provider):
    name = "ytmusic"
    hosts = ("music.youtube.com",)
    role = "resolve"

    def matches(self, url):
        return "music.youtube.com" in (url or "").lower()

    def tracks(self, url):
        u = (url or "").strip()
        if "/browse/" in u:
            bid = u.split("/browse/")[-1].split("?")[0].split("&")[0]
            return album(bid)
        m = re.search(r"[?&]list=([A-Za-z0-9_-]+)", u)
        if m and "watch" not in u and "/playlist" in u:
            tracks = playlist(m.group(1))
            if not tracks:
                from . import youtube
                try:
                    _, tracks = youtube.playlist(u)
                except Exception as e:
                    warn("yt-dlp playlist fallback failed: %s" % e)
                    tracks = []
            return tracks
        from . import youtube
        return youtube.single(u)


PROVIDER = YTMusicProvider()
