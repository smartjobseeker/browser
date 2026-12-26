#!/bin/bash
set -e

# =============================================================================
# sjs-browser — Entrypoint
#
# Starts Chrome with CDP and VNC, then hands off to the bootstrap which
# fetches the latest signed release tarball, verifies it, and execs the
# runtime that connects to the SJS server and relays CDP traffic.
# =============================================================================

# --- Validate required env vars ---
if [ -z "$SJS_SERVER_URL" ]; then
  echo "[FATAL] SJS_SERVER_URL is required (e.g., wss://www.smartjobseeker.com/tunnel)"
  exit 1
fi

# The device key: SJS_API_TOKEN, the key an earlier enrolment kept in /data,
# or a one-time SJS_ENROL_TOKEN traded for one now (enrol.sh says which wins).
SJS_API_TOKEN="$(/sjs-browser/enrol.sh)"
export SJS_API_TOKEN

CDP_PORT=9222
VNC_PORT="${SJS_VNC_PORT:-5900}"
# The live view in the dashboard comes through the tunnel, from inside this
# container. So this VNC server listens inside the container only, and its
# password is not a secret: nothing outside can reach it. It used to listen
# on every address with the same constant, which every install shares and
# the dashboard sends, so publishing the port gave the screen, and the
# keyboard, to the whole network.
# shellcheck disable=SC2034 # read by chrome-common.sh
VNC_PASSWORD="secret"
# shellcheck disable=SC2034 # read by chrome-common.sh
VNC_BIND_ADDR="127.0.0.1"
# A VNC client on your own network is a second server, on its own port and
# with your own password. Without a password of your own there is none. VNC
# reads the first 8 characters of a password only.
VNC_LAN_PORT="${SJS_VNC_LAN_PORT:-5901}"
VNC_LAN_PASSWORD=""
if [ -n "${SJS_VNC_PASSWORD:-}" ] && [ "$SJS_VNC_PASSWORD" != "secret" ]; then
  VNC_LAN_PASSWORD="$SJS_VNC_PASSWORD"
elif [ -n "${SJS_VNC_PASSWORD:-}" ]; then
  echo "[VNC] SJS_VNC_PASSWORD is the public default; the network view stays off. Set a password of your own to use a VNC client."
fi
SESSION_DIR="/data/sessions/chrome-user-data"
SOCAT_BIND_ADDR="127.0.0.1"
# Chrome runs as the image's own user, not as root, and with its sandbox on
# wherever the container allows one (chrome-common.sh has the why and the
# fallbacks). SJS_CHROME_ROOT=1 runs it as root, as images before this did.
# shellcheck disable=SC2034 # read by chrome-common.sh
CHROME_RUN_AS="sjs"
if [ "${SJS_CHROME_ROOT:-}" = "1" ]; then
  CHROME_RUN_AS=""
  echo "[Chrome] SJS_CHROME_ROOT=1: Chrome runs as root"
fi
# shellcheck disable=SC2034 # read by chrome-common.sh
CHROME_SANDBOX="${SJS_CHROME_SANDBOX:-auto}"

# The router and the other machines in the house are not for whoever steers the
# live view, nor for a page (chrome-common.sh, "The home network").
# shellcheck disable=SC2034 # read by chrome-common.sh
BLOCK_HOME_NETWORK=1

# Start Chrome + VNC + socat (shared logic)
# shellcheck source=chrome-common.sh
source /chrome-common.sh

echo "============================================"
echo " Smart Job Seeker — sjs-browser"
if [ -n "$VNC_LAN_PASSWORD" ]; then
  echo "   VNC:    port $VNC_LAN_PORT, with your password"
else
  echo "   VNC:    off (the dashboard's live view needs no port)"
fi
echo "   Server: $SJS_SERVER_URL"
echo "============================================"

# Hand off to the bootstrap, which fetches the latest signed release
# tarball, verifies its signature, swaps the /data/app/current symlink,
# and exec's the runtime. Falls back to the baked image source if the
# fetch / verification fails.
exec /sjs-browser/bootstrap.sh
