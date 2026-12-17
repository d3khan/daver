def build_search_query(title, artist=""):
    """Compose a search query from a track's title and artist.

    Title first (YouTube/YTM relevance), artist appended unless the title
    already contains it. Never invents an artist: a bare title stays bare.
    Callers must NOT apply this to a direct URL — only to text searches.
    """
    title = (title or "").strip()
    artist = (artist or "").strip()
    if not artist:
        return title
    if not title:
        return artist
    if artist.lower() in title.lower():
        return title
    return ("%s %s" % (title, artist)).strip()


def score_candidate(candidate, title, artist):
    """Rank a search-result candidate against the desired title/artist.

    Higher is better. Prefers an artist match so an ambiguous title resolves to
    the intended artist's video instead of a different artist's song. Handles
    both plain artist fields and YouTube Music's `artists: [{name}]` list.
    """
    score = 0
    cand = candidate or {}
    cand_title = (cand.get("title") or "").lower()
    cand_artist = (cand.get("artist") or cand.get("channel")
                   or cand.get("uploader") or cand.get("authors")
                   or cand.get("artists") or "")
    if isinstance(cand_artist, list):
        parts = []
        for a in cand_artist:
            if isinstance(a, dict):
                parts.append(a.get("name") or "")
            else:
                parts.append(str(a or ""))
        cand_artist = " ".join(parts)
    cand_artist = (cand_artist or "").lower()
    title = (title or "").lower()
    artist = (artist or "").lower()
    if title and title in cand_title:
        score += 40
    if artist:
        # Match any comma-separated artist name, not just the whole string.
        names = [p.strip() for p in artist.split(",") if p.strip()] or [artist]
        if any(n in cand_artist for n in names):
            score += 50
        if any(n in cand_title for n in names):
            score += 25
    return score


def make_track(id, title, artists, cover_url=None, duration_ms=0,
               track_number=None, folder_name=None, playlist_url=None,
               album=None, source_kind="matched", playlist_cover_url=None,
               preview_url=None):
    t = {"id": id, "title": title or "Unknown Title",
         "artists": [a for a in (artists or []) if a] or ["Unknown Artist"],
         "cover_url": cover_url, "duration_ms": int(duration_ms or 0),
         "source_kind": source_kind}
    if track_number is not None: t["track_number"] = int(track_number)
    if folder_name: t["folder_name"] = folder_name
    if playlist_url: t["playlist_url"] = playlist_url
    if album: t["album"] = album
    if playlist_cover_url: t["playlist_cover_url"] = playlist_cover_url
    if preview_url: t["preview_url"] = preview_url
    return t

class Provider:
    name = "base"
    hosts = ()
    role = "meta"
    def matches(self, url: str) -> bool:
        u = (url or "").lower()
        return any(h in u for h in self.hosts)
    def tracks(self, url: str):
        raise NotImplementedError
