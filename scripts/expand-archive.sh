#!/usr/bin/env bash
# Expand a downloaded archive into a directory.
#
# usage: expand-archive.sh ARCHIVE DEST
#
# The pinned uv artifact is a zip on Windows, and Git Bash on a Windows host
# ships no unzip - so a host that has no unzip expands the archive with
# PowerShell instead. A broken unzip is no better than none, so a failed
# extraction falls through to the same fallback.
set -e

archive="$1"
dest="$2"

case "$archive" in
  *.zip)
    if command -v unzip > /dev/null 2>&1 && unzip -q "$archive" -d "$dest"; then
      exit 0
    fi
    if command -v powershell > /dev/null 2>&1; then
      win_archive="$(cygpath -w "$archive")"
      win_dest="$(cygpath -w "$dest")"
      powershell -NoProfile -NonInteractive -Command \
        "Expand-Archive -LiteralPath '$win_archive' -DestinationPath '$win_dest' -Force"
      exit 0
    fi
    echo "expand-archive: no unzip or powershell to expand $archive" >&2
    exit 1
    ;;
  *)
    # -o: never adopt the archive's recorded uid (1001) when run as root.
    tar -o -xzf "$archive" -C "$dest"
    ;;
esac
