#!/bin/bash
# =============================================================================
# sjs-browser — the device key, from SJS_API_TOKEN, a kept key, or enrolment
#
# Prints the device key to use on stdout, or explains on stderr and fails.
#
#   1. SJS_API_TOKEN, when set: a key made on the My Devices page. It wins, so
#      an install that sets it keeps working exactly as before.
#   2. The key a past enrolment kept in the volume ($SJS_DEVICE_KEY_FILE).
#   3. SJS_ENROL_TOKEN: the one-time token an agent's `set_up_browser` call
#      put in the command. It is traded once at SJS_ENROL_URL for this
#      device's own key, which is kept for the starts after this one. The
#      token is spent then, so the container's environment holding it on
#      later starts holds nothing that works.
#
# A token rather than a key in the command because the agent's conversation is
# stored by its provider, and a device key does not expire. The server side is
# oss `src/lib/server/mcp/device-enrolment.ts`.
#
# In the image, not in the auto-updated runtime: the entrypoint needs the key
# before the bootstrap runs, so an image older than this one cannot enrol.
# =============================================================================
set -euo pipefail

KEY_FILE="${SJS_DEVICE_KEY_FILE:-/data/device-key}"

if [ -n "${SJS_API_TOKEN:-}" ]; then
  printf '%s\n' "$SJS_API_TOKEN"
  exit 0
fi

if [ -s "$KEY_FILE" ]; then
  key="$(head -n 1 "$KEY_FILE")"
  if [[ "$key" =~ ^sjs_[0-9a-f]{64}$ ]]; then
    printf '%s\n' "$key"
    exit 0
  fi
  echo "[Enrol] $KEY_FILE does not hold a device key; ignoring it." >&2
fi

if [ -z "${SJS_ENROL_TOKEN:-}" ]; then
  echo "[FATAL] SJS_API_TOKEN is required (get it from your SJS dashboard, My Devices)" >&2
  exit 1
fi

# A token is base64url, a dot, base64url. Checked so it can go into the JSON
# below as it is.
if ! [[ "$SJS_ENROL_TOKEN" =~ ^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ ]]; then
  echo "[FATAL] SJS_ENROL_TOKEN is not an enrolment token. Ask your agent for a new one." >&2
  exit 1
fi

# wss://host/tunnel -> https://host/api/mcp/device-enrol, unless told.
url="${SJS_ENROL_URL:-}"
if [ -z "$url" ]; then
  if [ -z "${SJS_SERVER_URL:-}" ]; then
    echo "[FATAL] SJS_ENROL_URL or SJS_SERVER_URL is required to enrol" >&2
    exit 1
  fi
  base="${SJS_SERVER_URL%/}"
  base="${base%/tunnel}"
  url="${base/#ws/http}/api/mcp/device-enrol"
fi

echo "[Enrol] Trading the enrolment token for this device's key at $url" >&2
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
status="$(curl -sS --max-time 30 --retry 3 --retry-connrefused \
  -o "$body" -w '%{http_code}' \
  -H 'content-type: application/json' \
  --data "{\"token\":\"$SJS_ENROL_TOKEN\"}" \
  "$url")" || {
  echo "[FATAL] Could not reach $url to enrol" >&2
  exit 1
}

if [ "$status" != "200" ]; then
  reason="$(jq -r '.error // empty' "$body" 2>/dev/null || true)"
  echo "[FATAL] Enrolment refused ($status): ${reason:-no reason given}" >&2
  exit 1
fi

key="$(jq -r '.device_key // empty' "$body")"
if ! [[ "$key" =~ ^sjs_[0-9a-f]{64}$ ]]; then
  echo "[FATAL] The server's answer held no device key" >&2
  exit 1
fi

# Kept before it is used: a key the server made and this device lost would be
# a device nobody can reconnect without a new token.
mkdir -p "$(dirname "$KEY_FILE")"
(umask 077 && printf '%s\n' "$key" > "$KEY_FILE.tmp")
mv "$KEY_FILE.tmp" "$KEY_FILE"
echo "[Enrol] Enrolled as \"$(jq -r '.name // "this device"' "$body")\"; the key is kept in $KEY_FILE" >&2

printf '%s\n' "$key"
