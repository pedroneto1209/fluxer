#!/usr/bin/env bash
# Fetches chiaki-ng at the pinned commit into ../chiaki-ng (with the submodules the library needs).
set -euo pipefail
CHIAKI_REPO="https://github.com/streetpea/chiaki-ng.git"
CHIAKI_COMMIT="43728af2e639fecb8a7af1cd68c29820a40de973"
here="$(cd "$(dirname "$0")/.." && pwd)"
dest="$here/chiaki-ng"
if [ -d "$dest/.git" ] && [ "$(git -C "$dest" rev-parse HEAD)" = "$CHIAKI_COMMIT" ]; then
	echo "chiaki-ng already at $CHIAKI_COMMIT"
	sed -i '/CHIAKI_CURL_SCHANNEL_AIA=1/d' "$dest/lib/CMakeLists.txt"
	exit 0
fi
rm -rf "$dest"
git init -q "$dest"
git -C "$dest" remote add origin "$CHIAKI_REPO"
git -C "$dest" fetch -q --depth 1 origin "$CHIAKI_COMMIT"
git -C "$dest" checkout -q FETCH_HEAD
git -C "$dest" submodule update -q --init --depth 1 third-party/nanopb third-party/jerasure third-party/gf-complete third-party/curl
# On Windows chiaki-ng enables CURLSSLOPT_SCHANNEL_AIA, which its bundled curl does not
# define. That code is only for Remote Play over the internet (PSN holepunch), which we never
# use, so drop the define.
sed -i '/CHIAKI_CURL_SCHANNEL_AIA=1/d' "$dest/lib/CMakeLists.txt"
if grep -q 'CHIAKI_CURL_SCHANNEL_AIA=1' "$dest/lib/CMakeLists.txt"; then
	echo "could not remove CHIAKI_CURL_SCHANNEL_AIA" >&2
	exit 1
fi
echo "chiaki-ng at $(git -C "$dest" rev-parse HEAD)"
