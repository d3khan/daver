"""Spotify provider — track / album / playlist metadata via spotapi (public, no auth needed)."""
import asyncio
import os
import re
import sys
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from core.events import warn
from .base import make_track

try:
    import spotapi
    AVAILABLE = True
except Exception as e:
    warn("spotapi not available for Spotify: %s" % e)
    AVAILABLE = False

import os

RE_URL = re.compile(r"open\.spotify\.com/(track|album|playlist)/([A-Za-z0-9]+)")

def _parse_kind_id(url):
    u = (url or "").strip().split("?")[0]
    if u.startswith("spotify:"):
        p = u.split(":")
        if len(p) >= 3:
            return p[1], p[2], u
    m = RE_URL.search(u)
    if m:
        return m.group(1), m.group(2), u
    return None, None, u

def _artists_from_spotapi(track):
    """Convert spotapi track object to list of artist names.
    Handles both TrackDetails (first_artist/other_artists) and PlaylistTrack (artists)."""
    names = []
    # PlaylistTrack / AlbumTrack format: track.artists.items
    if hasattr(track, 'artists') and track.artists and hasattr(track.artists, 'items'):
        for a in track.artists.items:
            if a.profile and a.profile.name:
                names.append(a.profile.name)
    # TrackDetails format: track.first_artist.items + track.other_artists.items
    if hasattr(track, 'first_artist') and track.first_artist and hasattr(track.first_artist, 'items'):
        for a in track.first_artist.items:
            if a.profile and a.profile.name:
                names.append(a.profile.name)
    if hasattr(track, 'other_artists') and track.other_artists and hasattr(track.other_artists, 'items'):
        for a in track.other_artists.items:
            if a.profile and a.profile.name:
                names.append(a.profile.name)
    return names

def _best_cover_from_images(images):
    """Get best quality cover URL from spotapi Images object."""
    if not images or not images.items:
        return None
    # Get first image item's sources
    img = images.items[0]
    if not img.sources:
        return None
    best = max(img.sources, key=lambda s: s.width or 0)
    return best.url

def _best_cover(album):
    """Get best quality cover URL from spotapi album."""
    if not album or not album.cover_art:
        return None
    sources = album.cover_art.sources
    if not sources:
        return None
    best = max(sources, key=lambda s: s.width or 0)
    return best.url

def _duration_ms(track):
    """Get duration in milliseconds from track."""
    if hasattr(track, 'duration') and track.duration:
        return getattr(track.duration, 'total_milliseconds', 0)
    if hasattr(track, 'track_duration') and track.track_duration:
        return getattr(track.track_duration, 'total_milliseconds', 0)
    return 0

def _to_track(track, i, folder, page_url, collection_cover=None, album_obj=None):
    """Convert spotapi track to our track format."""
    track_id = track.uri if track.uri.startswith('spotify:') else track.id
    page = "https://open.spotify.com/track/%s" % track.id
    # TrackDetails uses first_artist/other_artists, PlaylistTrack/AlbumTrack uses artists
    artists = _artists_from_spotapi(track)
    # AlbumTrack doesn't have album_of_track; use passed album_obj
    album_name = None
    cover_url = collection_cover
    if hasattr(track, 'album_of_track') and track.album_of_track:
        album_name = track.album_of_track.name
        cover_url = _best_cover(track.album_of_track)
    elif album_obj:
        album_name = album_obj.name
    duration_ms = _duration_ms(track)
    
    return make_track(
        id=page,
        title=track.name or "Unknown",
        artists=artists or ["Spotify"],
        cover_url=cover_url,
        duration_ms=duration_ms,
        track_number=getattr(track, 'track_number', (i + 1) if i is not None else None),
        folder_name=folder,
        playlist_url=page_url if folder else None,
        album=album_name,
        source_kind="spotify",
        playlist_cover_url=collection_cover if folder else None,
        preview_url=None,  # spotapi doesn't provide preview URLs
    )

async def _fetch_playlist_tracks(playlist_url, folder, page_url, collection_cover):
    """Fetch all tracks from a playlist (handles pagination)."""
    out = []
    i = 0
    async for page in spotapi.Public.get_playlist_tracks(playlist_url, limit=50):
        for t in page:
            if t.media_type in ('track', 'AUDIO'):
                out.append(_to_track(t, i, folder, page_url, collection_cover))
                i += 1
    return out

async def _fetch_album_tracks(album_url, folder, page_url, collection_cover, album_obj):
    """Fetch all tracks from an album."""
    out = []
    i = 0
    async for page in spotapi.Public.get_album_tracks(album_url, limit=50):
        for t in page:
            out.append(_to_track(t, i, folder, page_url, collection_cover, album_obj))
            i += 1
    return out

class SpotifyProvider:
    name = "spotify"
    hosts = ("open.spotify.com", "spotify.link")
    role = "resolve"

    def matches(self, url):
        u = (url or "").lower()
        return "open.spotify.com" in u or "spotify.link" in u or u.startswith("spotify:")

    def tracks(self, url):
        if not AVAILABLE:
            return []
        kind, sid, page = _parse_kind_id(url)
        if not kind or not sid:
            warn("Unrecognised Spotify URL: %s" % url)
            return []
        
        async def _run():
            try:
                if kind == "track":
                    track = await spotapi.Public.get_track(url)
                    return [_to_track(track, None, None, page, None)]
                
                elif kind == "album":
                    album = await spotapi.Public.get_album(url)
                    folder = album.name or "Spotify Album"
                    collection_cover = _best_cover(album)
                    page_url = "https://open.spotify.com/album/%s" % sid
                    return await _fetch_album_tracks(url, folder, page_url, collection_cover, album)
                
                elif kind == "playlist":
                    playlist = await spotapi.Public.get_playlist(url)
                    folder = playlist.name or "Spotify Playlist"
                    collection_cover = _best_cover_from_images(playlist.images)
                    page_url = "https://open.spotify.com/playlist/%s" % sid
                    return await _fetch_playlist_tracks(url, folder, page_url, collection_cover)
                
                return []
            except Exception as e:
                warn("Spotify resolve failed for %s: %s" % (url, e))
                return []
        
        return asyncio.run(_run())

PROVIDER = SpotifyProvider()