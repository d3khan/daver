#!/usr/bin/env bash
# build-sidecars.sh — PyInstaller build of the daver-searcher / daver-downloader
# sidecars into src-tauri/binaries/. Invoked by run.sh when Python sources change.
set -euo pipefail

cd "$(dirname "$0")"
[ -f src-tauri/tauri.conf.json ] || { echo "FATAL: not the repo root"; exit 1; }

TRIPLE=$(rustc -vV | awk '/^host:/{print $2}')
[ -n "$TRIPLE" ] || { echo "FATAL: rustc missing"; exit 1; }

BIN="src-tauri/binaries" PYD="src-tauri/python"
mkdir -p "$BIN"

PY="python3"
if [ -f venv/bin/activate ]; then
  # shellcheck disable=SC1091
  source venv/bin/activate; PY="$(pwd)/venv/bin/python"
elif [ -n "${VIRTUAL_ENV:-}" ]; then PY="$VIRTUAL_ENV/bin/python"; fi

"$PY" -m PyInstaller --version >/dev/null 2>&1 || { echo "FATAL: PyInstaller missing ($PY)"; exit 1; }

# Syntax + import gate
while IFS= read -r f; do
  "$PY" -m py_compile "$f"
done < <(find "$PYD" -name '*.py' -not -path '*__pycache__*')
( cd "$PYD" && "$PY" -c "import providers" )

for sc in daver-searcher daver-downloader; do
  NAME="$sc-$TRIPLE"
  if [[ "$(uname -s)" == MINGW* || "$(uname -s)" == MSYS* || "$OSTYPE" == "msys" ]]; then NAME="$NAME.exe"; fi
  VF="$PYD/version_info.txt"
  [ "$sc" = "daver-downloader" ] && VF="$PYD/version_info_downloader.txt"
  ARGS=(--onefile --noupx --clean --noconfirm --log-level WARN
    --name "$NAME" --distpath "$BIN"
    --collect-all yt_dlp
    --collect-submodules yt_dlp_plugins
    --collect-all yt_dlp_ejs
    --collect-all ytmusicapi
    --collect-all httpx
    --collect-all httpcore
    --collect-all anyio
    --collect-all jeepney
    --collect-all secretstorage
    --collect-all curl_cffi
    --hidden-import Crypto
    --hidden-import websockets
    --hidden-import requests
    --hidden-import urllib3
    --hidden-import mutagen
    --hidden-import brotli
    --hidden-import certifi
    --hidden-import _cffi_backend
    --hidden-import spotapi
    --hidden-import wreq
    --exclude-module gi
    --exclude-module tkinter)
  if [[ "$OSTYPE" == "msys" || "$OSTYPE" == "win32" || "$(uname -s)" == MINGW* ]]; then ARGS+=(--version-file "$VF"); fi
  echo "== building $sc -> $BIN/$NAME =="
  "$PY" -m PyInstaller "${ARGS[@]}" "$PYD/${sc#daver-}.py"
  chmod +x "$BIN/$NAME" 2>/dev/null || true
done

rm -rf build dist ./*.spec
echo "sidecars built:"
ls -la "$BIN"
