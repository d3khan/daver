import os, platform, shutil
from typing import Optional
from .events import warn

def cache_dir() -> str:
    if platform.system() == "Windows":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
        return os.path.join(base, "daver", "ffmpeg")
    return os.path.join(os.path.expanduser("~/.cache"), "daver")

def find_bundled() -> str:
    """Locate the bundled daver-ffmpeg sidecar (dev tree or frozen exe dir)."""
    import glob
    import sys
    here = os.path.dirname(os.path.abspath(__file__))
    root = os.path.dirname(os.path.dirname(here))
    try:
        exe_dir = os.path.dirname(os.path.abspath(sys.executable))
    except Exception:
        exe_dir = ""
    roots = [exe_dir, os.path.join(exe_dir, "binaries"),
             os.path.join(root, "binaries"),
             os.path.join(os.getcwd(), "src-tauri", "binaries")]
    exact = "daver-ffmpeg.exe" if os.name == "nt" else "daver-ffmpeg"
    for r in roots:
        if not r:
            continue
        p = os.path.join(r, exact)
        if os.path.isfile(p):
            return p
        for g in glob.glob(os.path.join(r, "daver-ffmpeg*")):
            if os.path.isfile(g):
                return g
    return ""


def prepare(ffmpeg_path: str) -> Optional[str]:
    if not ffmpeg_path or not os.path.exists(ffmpeg_path):
        return None
    d = cache_dir()
    try:
        os.makedirs(d, exist_ok=True)
        name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
        dest = os.path.join(d, name)
        if os.path.exists(dest) and os.path.getsize(dest) == os.path.getsize(ffmpeg_path):
            return d
        shutil.copy2(ffmpeg_path, dest)
        os.chmod(dest, 0o755)
        return d
    except Exception as e:
        warn(f"could not stage ffmpeg: {e}")
        return None

def exe(ffmpeg_path: str) -> str:
    if ffmpeg_path and os.path.isfile(ffmpeg_path):
        return ffmpeg_path
    return "ffmpeg"
