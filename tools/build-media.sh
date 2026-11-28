#!/usr/bin/env bash
set -euo pipefail

python="${PYTHON:-python3}"
requirements=tools/media-requirements.txt
"$python" -m venv --without-pip .media-venv
pip=("$python" -m pip --python .media-venv --disable-pip-version-check --no-input)
packages=(--only-binary=:all: --requirement "$requirements")
network=(--retries 1 --timeout 8)

if [[ -n "${XDG_CACHE_HOME:-}" ]]; then
  cache_key="$("$python" -c '
from hashlib import sha256
from pathlib import Path
from sys import version
from sysconfig import get_platform
import sys
print(sha256(Path(sys.argv[1]).read_bytes() + (version + get_platform()).encode()).hexdigest())
' "$requirements")"
  cache_root="$XDG_CACHE_HOME/musematrix-wheels"
  mkdir -p "$cache_root"
  wheels="$cache_root/$cache_key"
  if [[ ! -d "$wheels" ]]; then
    staged="$(mktemp -d "$cache_root/.download.XXXXXX")"
    trap '"$python" -c "from shutil import rmtree; import sys; rmtree(sys.argv[1], ignore_errors=True)" "$staged"' EXIT
    "${pip[@]}" download "${packages[@]}" "${network[@]}" --dest "$staged"
    "$python" -c 'import os, sys; os.rename(sys.argv[1], sys.argv[2])' "$staged" "$wheels" || [[ -d "$wheels" ]]
  else
    echo "Using cached media wheels"
  fi
  "${pip[@]}" install "${packages[@]}" --no-index --find-links "$wheels"
else
  "${pip[@]}" install "${packages[@]}" "${network[@]}"
fi

"${pip[@]}" check
YTDLP_PATH= node lib/media-tools.js
