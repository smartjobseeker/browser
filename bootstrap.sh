#!/bin/bash
# Bootstrap auto-update for sjs-browser.
#
# On container start: try to fetch the latest signed release tarball from
# https://github.com/smartjobseeker/browser/releases/latest, verify the
# signature against the public key baked into the image at
# /sjs-browser/release.pub, extract it under /data/app/<version>/, and
# point the /data/app/current symlink at it. Then exec the runtime from
# that directory.
#
# Failure modes are non-fatal: any error (network, signature, parse,
# extraction) keeps the existing /data/app/current pointer if one exists,
# or falls back to the source baked into the image at /sjs-browser/.
#
# This means the container is always runnable — even with no network on
# first boot, the baked fallback runs.

set -euo pipefail

CHANNEL="${SJS_BROWSER_CHANNEL:-stable}"
REPO="${SJS_BROWSER_REPO:-smartjobseeker/browser}"
APPS_DIR="/data/app"
PUBKEY="/sjs-browser/release.pub"
BAKED_DIR="/sjs-browser"
LOG_PREFIX="[bootstrap]"

log() { echo "$LOG_PREFIX $*"; }

# Whether to fetch new releases at all. The channel says which ones to follow;
# its value "disabled" is the older way to turn updates off and still works.
# The outcome is exported as plain true or false, because main.ts checks for
# releases while it runs and has to agree with what was decided here.
AUTO_UPDATE="${SJS_BROWSER_AUTO_UPDATE:-true}"
case "${AUTO_UPDATE,,}" in
  true | 1 | yes | on) AUTO_UPDATE=true ;;
  false | 0 | no | off) AUTO_UPDATE=false ;;
  *)
    log "WARN: SJS_BROWSER_AUTO_UPDATE is '$AUTO_UPDATE', not true or false: updating"
    AUTO_UPDATE=true
    ;;
esac
if [ "$CHANNEL" = "disabled" ]; then AUTO_UPDATE=false; fi
export SJS_BROWSER_AUTO_UPDATE="$AUTO_UPDATE"

# True when version $1 is older than version $2. Compares the x.y.z part by
# number, and takes a pre-release (1.2.3-beta.1) as older than its release
# (1.2.3). `sed -n 1p` and not `head -1`: head leaves early, and under
# pipefail that can fail the pipe.
version_lt() {
  [ "$1" = "$2" ] && return 1
  local a_core="${1%%-*}" b_core="${2%%-*}"
  if [ "$a_core" != "$b_core" ]; then
    [ "$(printf '%s\n%s\n' "$a_core" "$b_core" | sort -V | sed -n 1p)" = "$a_core" ]
    return
  fi
  local a_pre="" b_pre=""
  if [ "$1" != "$a_core" ]; then a_pre="${1#*-}"; fi
  if [ "$2" != "$b_core" ]; then b_pre="${2#*-}"; fi
  if [ -z "$a_pre" ]; then return 1; fi
  if [ -z "$b_pre" ]; then return 0; fi
  [ "$(printf '%s\n%s\n' "$a_pre" "$b_pre" | sort -V | sed -n 1p)" = "$a_pre" ]
}

# The version a runtime directory says it is, from the file the release build
# writes into the signed tarball. Empty when there is none.
installed_version() {
  jq -r '.version // empty' "$1/.build-info.json" 2>/dev/null || true
}

is_plain_version() {
  [[ "$1" =~ ^[0-9]+(\.[0-9]+)*(-[0-9A-Za-z.]+)?$ ]]
}

# The release with the highest version, from a list of them on stdin.
highest_release() {
  local list best="" version
  list=$(cat)
  # Only a release that has both its files: one that is being published lacks them.
  while read -r version; do
    is_plain_version "$version" || continue
    if [ -z "$best" ] || version_lt "$best" "$version"; then best="$version"; fi
  done < <(jq -r '.[]
    | select(any(.assets[]?.name; endswith(".tar.gz")) and any(.assets[]?.name; endswith(".tar.gz.minisig")))
    | .tag_name | ltrimstr("v")' <<< "$list")
  jq --arg tag "v$best" 'map(select(.tag_name == $tag)) | .[0] // empty' <<< "$list"
}

# Resolve the release manifest for the configured channel.
#
# stable — GitHub's /releases/latest endpoint (excludes pre-releases).
# beta   — GitHub's /releases endpoint, which has the pre-releases too. Its
#          order is not to be trusted: it put 1.0.7-beta.9 above beta.10. So the
#          highest version is picked here (src/latest-release.ts does the same).
# v*.*.* — pinned tag (works for both stable and beta tags).
fetch_release_json() {
  local endpoint pick="cat"
  case "$CHANNEL" in
    stable)
      endpoint="https://api.github.com/repos/$REPO/releases/latest"
      ;;
    beta)
      endpoint="https://api.github.com/repos/$REPO/releases?per_page=30"
      pick="highest_release"
      ;;
    v*.*.*)
      # Pinned tag: SJS_BROWSER_CHANNEL=v0.5.27
      endpoint="https://api.github.com/repos/$REPO/releases/tags/$CHANNEL"
      ;;
    *)
      log "WARN: unknown channel '$CHANNEL', defaulting to stable"
      endpoint="https://api.github.com/repos/$REPO/releases/latest"
      ;;
  esac
  curl -fsSL --connect-timeout 10 --max-time 30 \
    -H "Accept: application/vnd.github+json" \
    "$endpoint" \
    | "$pick"
}

mkdir -p "$APPS_DIR"

UPDATED=false
if [ "$AUTO_UPDATE" = false ]; then
  log "auto-update is off, running what is installed (channel '$CHANNEL' is not followed)"
elif RELEASE_JSON=$(fetch_release_json 2>/dev/null); then
  TAG=$(echo "$RELEASE_JSON" | jq -r '.tag_name // empty')
  TARBALL_URL=$(echo "$RELEASE_JSON" | jq -r '.assets[]? | select(.name | endswith(".tar.gz")) | .browser_download_url' | head -1)
  SIG_URL=$(echo "$RELEASE_JSON" | jq -r '.assets[]? | select(.name | endswith(".tar.gz.minisig")) | .browser_download_url' | head -1)

  if [ -z "$TAG" ] || [ -z "$TARBALL_URL" ] || [ -z "$SIG_URL" ]; then
    log "WARN: $CHANNEL release manifest missing tarball or signature asset"
  else
    VERSION="${TAG#v}"
    TARGET_DIR="$APPS_DIR/$VERSION"

    if [ -d "$TARGET_DIR" ] && [ -f "$TARGET_DIR/.build-info.json" ]; then
      log "$TAG already on disk, skipping download"
      UPDATED=true
    else
      log "downloading $TAG from $REPO..."
      TMP_DIR=$(mktemp -d)
      trap 'rm -rf "$TMP_DIR"' EXIT

      if curl -fsSL --connect-timeout 10 --max-time 120 -o "$TMP_DIR/app.tar.gz" "$TARBALL_URL" \
         && curl -fsSL --connect-timeout 10 --max-time 30 -o "$TMP_DIR/app.tar.gz.minisig" "$SIG_URL"; then
        if minisign -Vm "$TMP_DIR/app.tar.gz" -p "$PUBKEY" > /dev/null 2>&1; then
          # Extract to a .tmp dir then atomic-rename so a partially-extracted
          # archive can never become $TARGET_DIR.
          rm -rf "$TARGET_DIR.tmp"
          mkdir -p "$TARGET_DIR.tmp"
          if tar xzf "$TMP_DIR/app.tar.gz" -C "$TARGET_DIR.tmp"; then
            # The signature covers the tarball, not the tag the manifest
            # gives it. So an older signed build could be offered under a
            # newer tag and would install as current. The tarball carries its
            # own version inside the signed bytes: it has to be the one asked
            # for.
            SIGNED_VERSION=$(installed_version "$TARGET_DIR.tmp")
            if [ "$SIGNED_VERSION" != "$VERSION" ]; then
              log "WARN: $TAG holds a build that says it is '${SIGNED_VERSION:-unknown}', refusing to install"
              rm -rf "$TARGET_DIR.tmp"
            else
              mv -Tf "$TARGET_DIR.tmp" "$TARGET_DIR"
              log "extracted $TAG to $TARGET_DIR"
              UPDATED=true
            fi
          else
            log "WARN: tar extract failed for $TAG"
            rm -rf "$TARGET_DIR.tmp"
          fi
        else
          log "WARN: signature verification FAILED for $TAG — refusing to install"
        fi
      else
        log "WARN: download failed for $TAG"
      fi

      rm -rf "$TMP_DIR"
      trap - EXIT
    fi

    # The stable and beta channels only move forward. A manifest that names an
    # older release than the one running, signed as it is, is a step back
    # nobody asked for: releases are never withdrawn, they are followed by a
    # newer one. A pinned tag (SJS_BROWSER_CHANNEL=v1.0.5) is asked for, so it
    # is followed in either direction.
    if [ "$UPDATED" = true ] && [ -L "$APPS_DIR/current" ]; then
      case "$CHANNEL" in
        v*.*.*) ;;
        *)
          RUNNING_VERSION=$(installed_version "$APPS_DIR/current")
          if [ -n "$RUNNING_VERSION" ] && is_plain_version "$RUNNING_VERSION" \
             && is_plain_version "$VERSION" && version_lt "$VERSION" "$RUNNING_VERSION"; then
            log "WARN: $CHANNEL offers $TAG, older than the running $RUNNING_VERSION: keeping $RUNNING_VERSION"
            UPDATED=false
          fi
          ;;
      esac
    fi

    if [ "$UPDATED" = true ] && [ -d "$TARGET_DIR" ]; then
      # Atomic symlink swap: ln -s + mv -Tf rather than ln -sfn directly
      # so a torn pointer is impossible (mv is atomic on the same fs).
      ln -sfn "$TARGET_DIR" "$APPS_DIR/current.new"
      if [ -L "$APPS_DIR/current" ]; then
        PREV=$(readlink "$APPS_DIR/current")
        if [ "$PREV" != "$TARGET_DIR" ]; then
          ln -sfn "$PREV" "$APPS_DIR/previous" 2>/dev/null || true
        fi
      fi
      mv -Tf "$APPS_DIR/current.new" "$APPS_DIR/current"
      log "current → $TARGET_DIR"
    fi
  fi
else
  log "WARN: failed to fetch release manifest from GitHub (offline?)"
fi

# Pick the runtime in priority order:
#   1. /data/app/current — installed by a previous bootstrap run
#   2. /sjs-browser      — baked into the image as a fallback
RUNTIME_DIR=""
if [ -L "$APPS_DIR/current" ] && [ -d "$APPS_DIR/current" ]; then
  RUNTIME_DIR="$APPS_DIR/current"
  log "running from $(readlink "$APPS_DIR/current")"
elif [ -d "$BAKED_DIR/src" ]; then
  RUNTIME_DIR="$BAKED_DIR"
  log "running from baked fallback ($BAKED_DIR)"
fi

if [ -z "$RUNTIME_DIR" ]; then
  echo "[bootstrap] FATAL: no runtime available (no /data/app/current and no baked src)"
  exit 1
fi

cd "$RUNTIME_DIR"
exec ./node_modules/.bin/tsx ./src/main.ts
