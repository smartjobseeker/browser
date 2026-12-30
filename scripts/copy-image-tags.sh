#!/usr/bin/env bash
# Copy image tags from one registry to another, byte for byte: the copy has the
# same digest, so it is the build that was tested and not a second one.
#
# Usage: scripts/copy-image-tags.sh <from-image> <to-image> <tag>...
#
# :latest and :beta move. A version tag never does: one that already exists at
# the destination with another digest is refused, and one with the same digest
# is left alone, so a failed run can be started again.

set -euo pipefail

if [ "$#" -lt 3 ]; then
  echo "Usage: $0 <from-image> <to-image> <tag>..." >&2
  exit 2
fi

from="$1"
to="$2"
shift 2

# Through JSON: buildx 0.21 prints its whole summary for {{.Manifest.Digest}}.
digest() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -er .digest
}

# The digest at the destination, or nothing when the tag is not there. Any other
# failure (a timeout, a refused login) stops the run: taken for "not there", it
# would let a version tag be overwritten.
existing_digest() {
  local out
  if out="$(docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>&1)"; then
    jq -er .digest <<< "$out"
  elif [[ "$out" == *"$1: not found"* ]]; then
    return 0
  else
    printf 'Could not tell whether %s exists:\n%s\n' "$1" "$out" >&2
    return 1
  fi
}

# Before the first copy, so that a typo in the last tag copies nothing.
for tag in "$@"; do
  if [[ ! "$tag" =~ ^(latest|beta|v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9.]+)?)$ ]]; then
    printf 'Tag must be latest, beta or vX.Y.Z[-suffix] (got: %q)\n' "$tag" >&2
    exit 1
  fi
done

for tag in "$@"; do
  want="$(digest "$from:$tag")"
  have="$(existing_digest "$to:$tag")"

  if [ "$have" = "$want" ]; then
    echo "$to:$tag is already $want"
    continue
  fi
  if [ -n "$have" ] && [[ "$tag" == v* ]]; then
    echo "$to:$tag exists with another digest: $have, not $want." >&2
    echo "Image tags are immutable — fix-forward with a new version." >&2
    exit 1
  fi

  # By digest: :beta may move between the look above and the copy.
  docker buildx imagetools create -t "$to:$tag" "$from@$want"

  got="$(digest "$to:$tag")"
  if [ "$got" != "$want" ]; then
    echo "$to:$tag came out as $got, not $want." >&2
    exit 1
  fi
  echo "Copied $tag: $want"
done
