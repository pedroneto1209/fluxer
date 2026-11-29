#!/usr/bin/env bash
# Fetches chiaki-ng at the pinned commit into ../chiaki-ng (with the submodules the library needs).
set -euo pipefail
CHIAKI_REPO="https://github.com/streetpea/chiaki-ng.git"
CHIAKI_COMMIT="43728af2e639fecb8a7af1cd68c29820a40de973"
here="$(cd "$(dirname "$0")/.." && pwd)"
dest="$here/chiaki-ng"
if [ -d "$dest/.git" ] && [ "$(git -C "$dest" rev-parse HEAD)" = "$CHIAKI_COMMIT" ]; then
	echo "chiaki-ng already at $CHIAKI_COMMIT"
	exit 0
fi
rm -rf "$dest"
git init -q "$dest"
git -C "$dest" remote add origin "$CHIAKI_REPO"
git -C "$dest" fetch -q --depth 1 origin "$CHIAKI_COMMIT"
git -C "$dest" checkout -q FETCH_HEAD
git -C "$dest" submodule update -q --init --depth 1 third-party/nanopb third-party/jerasure third-party/gf-complete third-party/curl
echo "chiaki-ng at $(git -C "$dest" rev-parse HEAD)"
