#!/usr/bin/env bash
# The Chrome pin in the Dockerfile, against Google's current stable release.
#
#   scripts/chrome-pin.sh check    exit 1 when stable has moved on
#   scripts/chrome-pin.sh update   rewrite the version and the checksum
#
# The image pins Chrome to one version and to its bytes (the Dockerfile says
# why). A pin that nobody bumps is an old browser: this is the bump, and the
# weekly "Chrome pin" workflow runs the check.
#
# The checksum comes from Google's package index, over TLS, at the time of the
# bump. From then on a rebuild gets those bytes or fails.
set -euo pipefail

cd "$(dirname "$0")/.."

INDEX_URL="https://dl.google.com/linux/chrome/deb/dists/stable/main/binary-amd64/Packages"

die() {
  echo "chrome-pin: $*" >&2
  exit 2
}

# One field of the google-chrome-stable entry in the index on stdin.
field() {
  awk -v want="$1:" '
    /^Package: google-chrome-stable$/ { found = 1; next }
    found && /^$/ { exit }
    found && $1 == want { print $2; exit }
  '
}

mode="${1:-check}"
case "$mode" in
  check | update) ;;
  *) die "usage: $0 [check|update]" ;;
esac

index=$(curl -fsSL --max-time 60 "$INDEX_URL") || die "could not read $INDEX_URL"
version=$(field Version <<< "$index")
sha256=$(field SHA256 <<< "$index")
[[ $version =~ ^[0-9]+(\.[0-9]+){3}-[0-9]+$ ]] || die "unexpected version in the index: '$version'"
[[ $sha256 =~ ^[0-9a-f]{64}$ ]] || die "unexpected checksum in the index: '$sha256'"

pinned=$(sed -nE 's/^ARG CHROME_VERSION=(.+)$/\1/p' Dockerfile)
[ -n "$pinned" ] || die "no CHROME_VERSION line in the Dockerfile"

if [ "$pinned" = "$version" ]; then
  echo "Chrome pin is current: $pinned"
  exit 0
fi

if [ "$mode" = "check" ]; then
  echo "Chrome pin is behind: the Dockerfile has $pinned, stable is $version." >&2
  echo "Run scripts/chrome-pin.sh update, build and try the image, and release it." >&2
  exit 1
fi

sed -i -E \
  -e "s/^ARG CHROME_VERSION=.+$/ARG CHROME_VERSION=$version/" \
  -e "s/^ARG CHROME_SHA256=.+$/ARG CHROME_SHA256=$sha256/" \
  Dockerfile
echo "Chrome pin: $pinned -> $version"
echo "Next: docker build, try the image (README, 'Building from source'), commit, release."
