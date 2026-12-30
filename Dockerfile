# Smart Job Seeker — sjs-browser
#
# Provides Chrome + the SJS browser channel client in a single container.
# Users run this on their NAS (TrueNAS, Synology, Unraid, QNAP) to import
# jobs with a browser of their own, without needing a desktop app.
#
# Services:
#   - Chrome with CDP (headful via Xvfb, visible via VNC)
#   - VNC inside the container for the dashboard's live view; a second
#     server on port 5901 for a VNC client, only with SJS_VNC_PASSWORD set
#   - bootstrap.sh, which on startup fetches the latest signed release
#     tarball from smartjobseeker/browser, verifies it, and runs it
#
# Required env vars:
#   SJS_SERVER_URL  — WebSocket tunnel URL (e.g., wss://www.smartjobseeker.com/tunnel)
#   SJS_API_TOKEN   — device key from the SJS dashboard (My Devices), or
#   SJS_ENROL_TOKEN — a one-time token an agent got from the MCP tool
#                     set_up_browser, traded on first start for a key kept
#                     in /data/device-key (enrol.sh)
#
# Optional env vars:
#   SJS_CHROME_ROOT     — "1" runs Chrome as root, as images before this did
#   SJS_CHROME_SANDBOX  — "off" keeps Chrome's sandbox off even where it works
#   SJS_VNC_PORT        — VNC port (default 5900)
#   SJS_PROXY_URL       — Proxy URL for Chrome
#   SJS_VNC_PASSWORD    — your own password; switches on VNC for a client on
#                         your network, on SJS_VNC_LAN_PORT (default 5901)
#   SJS_BROWSER_AUTO_UPDATE — "false" runs the code on disk and fetches nothing
#   SJS_BROWSER_CHANNEL — which releases to follow: "stable" (default), "beta"
#                         or a pinned tag like "v1.0.6". "disabled" is the older
#                         way to write SJS_BROWSER_AUTO_UPDATE=false
#
# Build context is the repo root (all sources live here, including the
# vendored chrome-common.sh shared with the cloud chrome/ dev image):
#   docker build -t sjs-browser .

# The client's packages, installed where npm is. The image itself has no npm:
# nothing in it runs it (bootstrap.sh starts tsx itself, a release brings its
# node_modules), and it carries packages of its own, whose holes the weekly scan
# would keep listing.
FROM node:24-slim AS packages
WORKDIR /sjs-browser
COPY package.json ./
RUN npm install --no-audit --no-fund

FROM ubuntu:26.04

# bash with pipefail for every RUN below: several pipe a download into
# something (`curl | tar`, `echo | sha256sum -c`), and under the default
# /bin/sh a pipe fails only if its LAST command does.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99

# Build metadata — passed by the release script and surfaced in the startup
# log so users can verify which image their TrueNAS app is actually running.
ARG SJS_BROWSER_BUILD_VERSION=dev
ARG SJS_BROWSER_BUILD_DATE=unknown
ENV SJS_BROWSER_BUILD_VERSION=${SJS_BROWSER_BUILD_VERSION}
ENV SJS_BROWSER_BUILD_DATE=${SJS_BROWSER_BUILD_DATE}

# Default channel for the bootstrap auto-update. `stable` (the release default)
# fetches the latest signed tarball from GitHub on every start. `disabled`
# skips the fetch so the baked code runs — required for the beta image,
# whose whole point is to ship unreleased code for testing. Users can still
# override per-container via the SJS_BROWSER_CHANNEL env var.
ARG SJS_BROWSER_DEFAULT_CHANNEL=stable
ENV SJS_BROWSER_CHANNEL=${SJS_BROWSER_DEFAULT_CHANNEL}

# Install Chrome, Xvfb, VNC, socat, Node.js, and dependencies. The upgrade is
# for what the base image carries itself: Ubuntu's fixes reach the archive
# before a new base image has them. Only a build without a layer cache gets
# them, which is how release.yml builds. pebble is a service manager that comes
# with the base image; tini is what starts things here.
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    # Chrome dependencies
    wget gnupg ca-certificates fonts-liberation \
    # ...the t64 suffixes are the 64-bit-time_t ABI renames; Ubuntu 24.04+
    # ships these as virtual packages only, so the bare names don't resolve.
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libcups2t64 libdbus-1-3 \
    libdrm2 libgbm1 libgtk-3-0t64 libnspr4 libnss3 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libxshmfence1 xdg-utils \
    # Display and VNC
    xvfb x11vnc \
    # The clipboard bridge between x11vnc and Chrome (chrome-common.sh, 2c)
    xclip x11-utils \
    # Real X11 key and mouse input
    xdotool \
    # X11 screen capture for debug screenshots (off the Chrome CDP queue,
    # so debug captures don't starve clickAt acks during login flows)
    scrot \
    # Port forwarding
    socat \
    # Process supervisor
    tini \
    # Health check + bootstrap fetch
    curl \
    # JSON parsing for preferences + bootstrap manifest parsing
    jq \
    # Unpacking the Node.js .tar.xz below (not in the base image)
    xz-utils \
    && rm -f /usr/bin/pebble \
    && rm -rf /var/lib/apt/lists/*

# minisign for bootstrap signature verification — installed from upstream
# release tarballs because Ubuntu 22.04 doesn't carry it (added in later
# releases). Pinned to 0.11 to match the host install used to sign
# tarballs in release.sh; bump together if either side moves.
ARG TARGETARCH=amd64
RUN MINISIGN_ARCH=$(case "$TARGETARCH" in amd64) echo x86_64;; arm64) echo aarch64;; *) echo "unsupported arch: $TARGETARCH" >&2; exit 1;; esac) \
    && curl -fsSL https://github.com/jedisct1/minisign/releases/download/0.11/minisign-0.11-linux.tar.gz \
       | tar xz -C /tmp \
    && install -m 0755 "/tmp/minisign-linux/${MINISIGN_ARCH}/minisign" /usr/local/bin/minisign \
    && rm -rf /tmp/minisign-linux

# Install Google Chrome, pinned to one version and to its bytes.
#
# WHICH VERSION: the current stable release, so the browser that renders pages
# from anywhere has the security fixes of the day. `scripts/chrome-pin.sh
# update` rewrites the two lines below from Google's package index, and the
# weekly "Chrome pin" workflow fails when stable has moved on, which is the
# reminder to bump and release an image.
#
# It used to be pinned to the build the server's automation library
# (patchright) was made for, and then stayed there: the library moved on to
# 156, the image sat at 149, nine majors behind stable by 2026-12. The library
# drives newer browsers fine (the desktop app follows stable daily, the dev
# image ran 157 through the whole browser test suite), so being current wins.
# After a bump, drive the built image once with the server's library before
# releasing (docs/SELF-HOSTED-BROWSER.md in the ops repo has the steps).
#
# WHY PINNED AT ALL: an unpinned `google-chrome-stable` changes on every
# rebuild with nothing in the build to say so. A pin makes a new browser a
# commit, and a release that someone tried.
#
# WHY A POOL .deb RATHER THAN `apt-get install pkg=<version>`: Google's apt repo
# only ever indexes the CURRENT release, so a version pin against it works for
# about a week and then fails permanently. The versioned .deb stays in the pool.
#
# The checksum is not ceremony. Pinning a version without pinning the bytes
# leaves a browser binary — the thing that renders untrusted pages — resolved by
# hostname alone.
#
# amd64 only: Google ships no arm64 Chrome for Linux. The guard makes that
# explicit instead of surfacing as "Unable to locate package" four layers on.
ARG CHROME_VERSION=159.0.8154.112-1
ARG CHROME_SHA256=41145cd1d7b45a1e6138cb5dd57af3ceadd500693c011638c9befc8be8cede84
RUN set -eu \
    && case "$TARGETARCH" in \
         amd64) ;; \
         *) echo "google-chrome-stable is amd64-only; unsupported arch: $TARGETARCH" >&2; exit 1;; \
       esac \
    && curl -fsSLo /tmp/google-chrome.deb \
       "https://dl.google.com/linux/chrome/deb/pool/main/g/google-chrome-stable/google-chrome-stable_${CHROME_VERSION}_amd64.deb" \
    && echo "${CHROME_SHA256}  /tmp/google-chrome.deb" | sha256sum -c - \
    && apt-get update \
    && apt-get install -y --no-install-recommends /tmp/google-chrome.deb \
    && rm /tmp/google-chrome.deb \
    && apt-mark hold google-chrome-stable \
    && rm -rf /var/lib/apt/lists/*

# `apt-mark hold` above is load-bearing, not belt-and-braces: Chrome's own
# postinst re-adds Google's apt repo, so without the hold any later
# `apt-get upgrade` in this or a downstream layer would walk straight past the
# pin and undo everything above.

# Install Node.js LTS from the official nodejs.org tarball.
#
# NOT via NodeSource's apt repo: its setup script logs a failed signing-key
# fetch but still exits 0, so when deb.nodesource.com started 403ing (2026-07-27)
# the repo was never added, apt silently fell back to Ubuntu's own `nodejs`
# package — which ships no npm — and the build only died four layers later on
# `npm install`. Upstream tarballs need no third-party key, and are built
# against glibc 2.28, so they survive base-image bumps.
#
# Bump NODE_VERSION and both checksums together (nodejs.org/dist/vX/SHASUMS256.txt).
# Dependabot doesn't read this line: the weekly image scan (scan.yml) is what
# says when it has fallen behind.
ARG NODE_VERSION=24.24.0
RUN set -eu \
    && case "$TARGETARCH" in \
         amd64) NODE_ARCH=x64;   NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17;; \
         arm64) NODE_ARCH=arm64; NODE_SHA256=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31;; \
         *) echo "unsupported arch: $TARGETARCH" >&2; exit 1;; \
       esac \
    && NODE_TARBALL="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz" \
    && curl -fsSLo "/tmp/${NODE_TARBALL}" \
       "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TARBALL}" \
    && echo "${NODE_SHA256}  /tmp/${NODE_TARBALL}" | sha256sum -c - \
    && tar -xJf "/tmp/${NODE_TARBALL}" -C /usr/local --strip-components=1 --no-same-owner \
       --exclude=README.md --exclude=LICENSE --exclude=CHANGELOG.md \
       --exclude='*/lib/node_modules' --exclude='*/bin/npm' --exclude='*/bin/npx' --exclude='*/bin/corepack' \
    && rm "/tmp/${NODE_TARBALL}" \
    # Fail here, loudly, rather than several layers downstream.
    && node --version

# The user Chrome runs as (chrome-common.sh, "Who runs Chrome"). A fixed id,
# so the profiles on a mounted volume keep one owner across images.
RUN groupadd --gid 10001 sjs \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin sjs

# Create data directory for Chrome profile persistence
RUN mkdir -p /data/sessions/chrome-user-data

# Copy tunnel client source
WORKDIR /sjs-browser
COPY package.json tsconfig.json ./
COPY src/ ./src/
COPY --from=packages /sjs-browser/node_modules ./node_modules

# What pages go out through (chrome-common.sh, "The home network"). Part of the
# image and not of the auto-updated client, because Chrome starts first.
COPY home-proxy.ts /sjs-browser/home-proxy.ts

# Public key the bootstrap uses to verify downloaded release tarballs.
COPY release.pub /sjs-browser/release.pub

# Managed Chrome policy. The live view relays the viewer's keyboard to the
# browser's own controls (the address bar, the menus), which the command
# filter (src/cdp-guard.ts) and the device rules (src/device-rules.ts) do not
# sit in front of: they guard what the SERVER sends over the tunnel, not what
# the keyboard reaches. Without this a typed `file:` address opens a file of
# the container on the screen the view relays. The policy refuses `file:`
# addresses however typed, shuts the OS file dialogs (open/save/print-to-file)
# and all downloads. Chrome reads every *.json here at startup, for every
# profile and whether Chrome runs as the user or as root. See
# chrome-policies/README.md and the ops repo planning/PRE-LAUNCH-REVIEW.md 3.15.
COPY chrome-policies/managed/ /etc/opt/chrome/policies/managed/

# Shared Chrome startup logic (vendored copy; canonical source is the cloud
# chrome/ image — keep the two in sync, see chrome-build-unification).
COPY chrome-common.sh /chrome-common.sh
COPY entrypoint.sh /entrypoint.sh
COPY bootstrap.sh /sjs-browser/bootstrap.sh
COPY enrol.sh /sjs-browser/enrol.sh
RUN chmod +x /chrome-common.sh /entrypoint.sh /sjs-browser/bootstrap.sh /sjs-browser/enrol.sh

# Health check — verify Chrome CDP is responsive
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["sh", "-c", "curl -sf http://127.0.0.1:9222/json/version > /dev/null || exit 1"]

# Use tini as PID 1 for proper signal handling and zombie reaping
ENTRYPOINT ["tini", "--"]
CMD ["/entrypoint.sh"]
