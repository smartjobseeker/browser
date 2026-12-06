#!/bin/bash
# =============================================================================
# Shared Chrome + VNC startup logic
#
# Sourced by both chrome/entrypoint.sh and sjs-browser/entrypoint.sh.
# Starts Xvfb, VNC, Chrome with CDP, and socat for port forwarding.
#
# Required vars (set before sourcing):
#   CDP_PORT           — External CDP port (e.g. 9222)
#   VNC_PORT           — VNC port (e.g. 5900)
#   VNC_PASSWORD       — VNC password (default: secret)
#   VNC_BIND_ADDR      — address the VNC server listens on (default: 0.0.0.0)
#   VNC_LAN_PASSWORD   — when set, a second VNC server for the network, with
#                        this password, on VNC_LAN_PORT (default: 5901)
#   SESSION_DIR        — Chrome user data directory
#   SOCAT_BIND_ADDR    — socat bind address: "0.0.0.0" (chrome) or "127.0.0.1" (tunnel)
#   EXTRA_CHROME_ARGS  — Array of extra Chrome flags (optional)
#   CHROME_RUN_AS      — user Chrome runs as instead of root (optional; see
#                        "Who runs Chrome" below)
#   CHROME_SANDBOX     — "auto" (default) or "off"
#
# Exports after sourcing:
#   CHROME_PID, VNC_PID, XVFB_PID, SOCAT_PID
# =============================================================================

INTERNAL_CDP_PORT=$((CDP_PORT + 1))

# --- Chrome preferences setup ---
setup_preferences() {
  local user_data_dir="${1:-$SESSION_DIR}"
  local prefs_dir="$user_data_dir/Default"
  local prefs_file="$prefs_dir/Preferences"
  mkdir -p "$prefs_dir"

  local prefs="{}"
  if [ -f "$prefs_file" ]; then
    prefs=$(cat "$prefs_file" 2>/dev/null || echo "{}")
  fi

  prefs=$(echo "$prefs" | jq '
    .credentials_enable_service = false |
    .profile.password_manager_enabled = false |
    .profile.exit_type = "Normal" |
    .profile.exited_cleanly = true |
    .session.restore_on_startup = 1 |
    .browser.show_home_button = false
  ')

  echo "$prefs" > "$prefs_file"
  echo "[Chrome] Preferences configured"
}

# --- Session data cleanup (clear tabs but keep cookies/login) ---
cleanup_session_data() {
  local user_data_dir="${1:-$SESSION_DIR}"
  for dir in "$user_data_dir/Default/Sessions" "$user_data_dir/Default/Session Storage"; do
    if [ -d "$dir" ]; then
      rm -rf "$dir"
      mkdir -p "$dir"
      echo "[Chrome] Cleared: $dir"
    fi
  done
}

# --- Remove stale lock files ---
cleanup_locks() {
  local user_data_dir="${1:-$SESSION_DIR}"
  rm -f "$user_data_dir"/Singleton* 2>/dev/null || true
}

# --- Pick a consistent viewport size seeded by session dir ---
get_viewport() {
  local sizes=("1920,1080" "1536,864" "1440,900" "1366,768" "1600,900" "1680,1050" "1280,800" "1280,720")
  local hash
  hash=$(echo -n "$SESSION_DIR" | md5sum | cut -c1-8)
  local index=$(( 16#$hash % ${#sizes[@]} ))
  echo "${sizes[$index]}"
}

# --- Per-credential profile switching ---
# The sjs-browser tunnel runtime writes the desired Chrome user-data dir to
# DESIRED_PROFILE_FILE so each platform account keeps its own cookies /
# remember-me state. The supervisor below relaunches Chrome on it and echoes
# the live dir into CURRENT_PROFILE_FILE (which the runtime waits on so it
# doesn't bridge to the previous account's CDP). When unset — the local-chrome
# image, or an older server that doesn't send a profile id — it falls back to
# the shared $SESSION_DIR. The value is validated to stay under /data/sessions.
DESIRED_PROFILE_FILE="/data/sessions/.desired-profile-dir"
CURRENT_PROFILE_FILE="/data/sessions/.current-profile-dir"

resolve_desired_profile_dir() {
  local dir=""
  if [ -f "$DESIRED_PROFILE_FILE" ]; then
    dir=$(head -c 256 "$DESIRED_PROFILE_FILE" 2>/dev/null | tr -d '\r\n')
  fi
  case "$dir" in
    /data/sessions/chrome-profiles/profile-*|"$SESSION_DIR") echo "$dir" ;;
    *) echo "$SESSION_DIR" ;;
  esac
}

# --- Who runs Chrome ---
# Chrome renders pages from anywhere, so it should not be root, not even in a
# container: a hole in the browser then lands on a user who owns nothing but
# the profiles. With CHROME_RUN_AS set, Chrome runs as that user. Everything
# else here (Xvfb, VNC, socat, the tunnel runtime) stays as it was.
#
# It falls back to root, and says so, wherever that cannot work: the user is
# missing from the image, the container may not switch user, or a profile
# directory cannot be handed over (a read-only or network volume, or no CHOWN
# capability). A container that is itself not root runs Chrome as whoever it
# is.
CHROME_AS=()
CHROME_IS_ROOT=1
if [ "$(id -u)" != "0" ]; then
  CHROME_IS_ROOT=0
  echo "[Chrome] This container is not root; Chrome runs as uid $(id -u)"
elif [ -n "${CHROME_RUN_AS:-}" ]; then
  if id "$CHROME_RUN_AS" > /dev/null 2>&1; then
    CHROME_HOME=$(getent passwd "$CHROME_RUN_AS" | cut -d: -f6)
    CHROME_GROUP=$(id -gn "$CHROME_RUN_AS")
    CHROME_AS=(setpriv --reuid="$CHROME_RUN_AS" --regid="$CHROME_RUN_AS" --init-groups
      env HOME="$CHROME_HOME" USER="$CHROME_RUN_AS" LOGNAME="$CHROME_RUN_AS")
    # Asked before anything is handed over: a container without the SETUID
    # and SETGID capabilities cannot become another user at all.
    if "${CHROME_AS[@]}" true 2> /dev/null; then
      CHROME_IS_ROOT=0
      echo "[Chrome] Runs as user $CHROME_RUN_AS, not as root"
    else
      CHROME_AS=()
      echo "[Chrome] This container may not switch user (no SETUID/SETGID capability); Chrome runs as root"
    fi
  else
    echo "[Chrome] No user '$CHROME_RUN_AS' in this image; Chrome runs as root"
  fi
fi

# Hand a profile directory to the user Chrome runs as. The preparation above
# it runs as root, and a profile made by an earlier image is root's. Only what
# is not the user's yet is touched, so a large profile costs one walk. Fails
# when the user still cannot write there afterwards.
own_profile() {
  local dir="$1"
  [ ${#CHROME_AS[@]} -gt 0 ] || return 0
  find "$dir" \! -user "$CHROME_RUN_AS" -exec chown -h "$CHROME_RUN_AS:$CHROME_GROUP" {} + 2> /dev/null
  "${CHROME_AS[@]}" test -w "$dir" && "${CHROME_AS[@]}" test -w "$dir/Default/Preferences"
}

# --- The sandbox ---
# Chrome's own sandbox keeps a page's process away from the rest of the
# browser. As root Chrome refuses to use it, and a container by default may
# not create the namespaces it needs, which is why this image ran with
# --no-sandbox. Running as a user makes it possible where the container allows
# it (docker run --cap-add SYS_ADMIN, or a seccomp profile that permits user
# namespaces). Whether it does is asked of Chrome itself: one headless start
# with the sandbox on. Only when that works is --no-sandbox left out.
CHROME_SANDBOX_ARGS=(--no-sandbox)
if [ "$CHROME_IS_ROOT" = "0" ] && [ "${CHROME_SANDBOX:-auto}" != "off" ]; then
  # No directory (the switch of user itself is not allowed here) is a "no".
  PROBE_DIR=$("${CHROME_AS[@]}" mktemp -d /tmp/sandbox-probe.XXXXXX 2> /dev/null) || PROBE_DIR=""
  if [ -n "$PROBE_DIR" ] && "${CHROME_AS[@]}" timeout 30 google-chrome-stable --headless=new --disable-gpu \
    --disable-dev-shm-usage --no-first-run --user-data-dir="$PROBE_DIR" \
    --dump-dom about:blank > /dev/null 2>&1; then
    CHROME_SANDBOX_ARGS=()
    echo "[Chrome] Sandbox: on"
  else
    echo "[Chrome] Sandbox: off (this container may not create the namespaces it needs; see the README)"
  fi
  if [ -n "$PROBE_DIR" ]; then rm -rf "$PROBE_DIR"; fi
elif [ "$CHROME_IS_ROOT" = "0" ]; then
  echo "[Chrome] Sandbox: off (CHROME_SANDBOX=off)"
fi

# =============================================================================
# Start services
# =============================================================================

# 1. Xvfb (virtual display)
rm -f /tmp/.X99-lock
Xvfb :99 -ac -screen 0 1920x1080x24 -nolisten tcp &
XVFB_PID=$!
sleep 2

if ! kill -0 $XVFB_PID 2>/dev/null; then
  echo "[FATAL] Xvfb failed to start"
  exit 1
fi
echo "[Xvfb] Started on display :99"

# 2. VNC server
x11vnc -display :99 \
  -rfbport "$VNC_PORT" \
  -listen "${VNC_BIND_ADDR:-0.0.0.0}" \
  -N -forever \
  -passwd "${VNC_PASSWORD:-secret}" \
  -shared \
  -noxdamage \
  2>/dev/null &
# shellcheck disable=SC2034 # exported to the sourcing entrypoint (see the header)
VNC_PID=$!
sleep 1
echo "[VNC] Started on port $VNC_PORT (${VNC_BIND_ADDR:-0.0.0.0})"

# 2b. A second VNC server for a client on the network, when the entrypoint
# asks for one. It has a port and a password of its own, so the first can
# stay where only this container reaches it.
if [ -n "${VNC_LAN_PASSWORD:-}" ]; then
  x11vnc -display :99 \
    -rfbport "${VNC_LAN_PORT:-5901}" \
    -listen 0.0.0.0 \
    -forever \
    -passwd "$VNC_LAN_PASSWORD" \
    -shared \
    -noxdamage \
    2>/dev/null &
  sleep 1
  echo "[VNC] Network view started on port ${VNC_LAN_PORT:-5901}"
fi

# 3. Prepare Chrome. Per-launch prep (preferences, session cleanup, locks) runs
#    inside the supervisor loop below, since the active user-data dir can change
#    per session (per-credential profiles).
VIEWPORT=$(get_viewport)
echo "[Chrome] Using viewport: $VIEWPORT"

CHROME_ARGS=(
  --remote-debugging-port="$INTERNAL_CDP_PORT"
  --remote-debugging-address=0.0.0.0
  # NOTE: --no-sandbox is added per launch below, only where it is needed
  #       (see "The sandbox" above).
  --no-first-run
  --no-default-browser-check
  --disable-background-networking
  --disable-sync
  --disable-translate
  --disable-dev-shm-usage
  # Disable GPU — running on Xvfb, no real GPU available.
  # Without this, Chrome's software GL renderer burns ~100% CPU idle.
  --disable-gpu
  --disable-software-rasterizer
  # Prevent timer/renderer throttling that causes CDP WebSocket hangs
  --disable-background-timer-throttling
  --disable-renderer-backgrounding
  --disable-backgrounding-occluded-windows
  --disable-ipc-flooding-protection
  --disable-features=CalculateNativeWinOcclusion
  # Window size
  --window-size="$VIEWPORT"
  "--window-position=0,0" # one flag, x,y
  # Disable session restore and crash prompts
  --disable-session-crashed-bubble
  --hide-crash-restore-bubble
  --no-restore-state
  # Disable password manager prompts
  --password-store=basic
  --disable-save-password-bubble
  # No automation marker on pages (navigator.webdriver) and no infobar
  --disable-blink-features=AutomationControlled
  --disable-infobars
  # WebRTC leak prevention
  --webrtc-ip-handling-policy=disable_non_proxied_udp
  --enforce-webrtc-ip-permission-check
  # NOTE: --user-data-dir is appended per-launch in the supervisor loop below —
  #       it varies per credential (see resolve_desired_profile_dir).
)

# Add any extra flags from the consumer
if [ ${#EXTRA_CHROME_ARGS[@]} -gt 0 ]; then
  CHROME_ARGS+=("${EXTRA_CHROME_ARGS[@]}")
fi

# Optional proxy support
if [ -n "$SJS_PROXY_URL" ]; then
  CHROME_ARGS=(--proxy-server="$SJS_PROXY_URL" "${CHROME_ARGS[@]}")
  echo "[Chrome] Using proxy: $SJS_PROXY_URL"
fi

# 4. Launch Chrome under a supervisor that respawns it if it exits, and also
# relaunches it on a different user-data dir when the runtime requests a
# per-credential profile switch (via DESIRED_PROFILE_FILE).
#
# Chrome quits when the user closes the last window (e.g. via VNC after
# clicking "Open Browser"). Without respawning, the tunnel client stays
# connected to a dead Chrome and the next CDP call fails with
# "Chrome CDP not available". 1 s backoff caps respawn rate.
(
  while true; do
    UDD=$(resolve_desired_profile_dir)
    setup_preferences "$UDD"
    cleanup_session_data "$UDD"
    cleanup_locks "$UDD"
    # Who runs this launch: the user, once the profile is theirs. Root, with
    # the sandbox off as root needs it, when it cannot be handed over.
    RUN_AS=("${CHROME_AS[@]}")
    RUN_SANDBOX=("${CHROME_SANDBOX_ARGS[@]}")
    if ! own_profile "$UDD"; then
      echo "[Chrome] WARNING: $UDD cannot be handed to $CHROME_RUN_AS (a read-only or network volume, or no CHOWN capability?); this launch runs as root"
      RUN_AS=()
      RUN_SANDBOX=(--no-sandbox)
    fi
    echo "$UDD" > "$CURRENT_PROFILE_FILE"
    echo "[Chrome] Launching on profile dir: $UDD"
    # Drop Chrome's container noise from stderr. In a container there is no
    # session bus, no /run/dbus/system_bus_socket, no UPower and no phone to
    # register for push — so Chrome logs the same handful of failures on a loop,
    # tens of lines per launch, forever. It degrades gracefully in every case;
    # the only real cost is that this buries anything worth reading. Hunting a
    # CDP bug on 2026-08-08 meant digging real evidence out of exactly this.
    #
    # Filtered rather than fixed on purpose. Silencing it properly means running
    # dbus daemons in the image, and the alternatives are worse: none of the
    # DBUS_SESSION_BUS_ADDRESS values work (they replace one unparseable address
    # with another — measured, all still 24 lines), and --password-store=basic
    # only removes 2 of 24.
    #
    # Matches specific known-benign patterns, never a blanket stderr drop, so a
    # real Chrome error still reaches the log.
    "${RUN_AS[@]}" google-chrome-stable "${RUN_SANDBOX[@]}" "${CHROME_ARGS[@]}" --user-data-dir="$UDD" about:blank \
      2> >(grep --line-buffered -vE 'dbus/(bus|object_proxy)\.cc|PHONE_REGISTRATION_ERROR|UPower/devices' >&2) &
    CHROME_CHILD=$!
    # Respawn onto a new profile dir as soon as the runtime requests one.
    while kill -0 "$CHROME_CHILD" 2>/dev/null; do
      if [ "$(resolve_desired_profile_dir)" != "$UDD" ]; then
        echo "[Chrome] Desired profile changed -> restarting Chrome"
        kill "$CHROME_CHILD" 2>/dev/null || true
        break
      fi
      sleep 1
    done
    wait "$CHROME_CHILD" 2>/dev/null || true
    echo "[Chrome] Process exited (code $?), respawning in 1s..."
    sleep 1
  done
) &
CHROME_PID=$!
echo "[Chrome] Supervisor started (PID $CHROME_PID), waiting for CDP on port $INTERNAL_CDP_PORT..."

# Wait for CDP to be ready
for _ in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:$INTERNAL_CDP_PORT/json/version" > /dev/null 2>&1; then
    echo "[Chrome] CDP ready on internal port $INTERNAL_CDP_PORT"
    break
  fi
  if ! kill -0 $CHROME_PID 2>/dev/null; then
    echo "[FATAL] Chrome process died"
    exit 1
  fi
  sleep 0.5
done

if ! curl -sf "http://127.0.0.1:$INTERNAL_CDP_PORT/json/version" > /dev/null 2>&1; then
  echo "[FATAL] CDP not ready after 15 seconds"
  exit 1
fi

# 5. socat for port forwarding (external CDP port -> internal CDP port)
socat TCP-LISTEN:"$CDP_PORT",fork,reuseaddr,bind="${SOCAT_BIND_ADDR:-0.0.0.0}" TCP:127.0.0.1:"$INTERNAL_CDP_PORT" &
SOCAT_PID=$!
sleep 0.5

if ! kill -0 $SOCAT_PID 2>/dev/null; then
  echo "[FATAL] socat failed to start"
  exit 1
fi
echo "[socat] Forwarding ${SOCAT_BIND_ADDR:-0.0.0.0}:$CDP_PORT -> 127.0.0.1:$INTERNAL_CDP_PORT"
