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
#   BLOCK_HOME_NETWORK — "1" keeps every page off private addresses (see "The
#                        home network" below); needs node and HOME_PROXY
#
# Read from the environment (optional):
#   TZ                    — the time zone Chrome reports (default: UTC)
#   SJS_BROWSER_LANGUAGES — the languages it reports, as Accept-Language orders
#                           them: "nl-NL,nl,en-US,en" (default: Chrome's en-US)
#
# Exports after sourcing:
#   CHROME_PID, VNC_PID, XVFB_PID, SOCAT_PID
#   SJS_BROWSER_KEEPS_APART — "1" when the browser can be given to others too
#   SJS_HOME_ADDRESS_FILE — where the runtime writes the house's public address
# =============================================================================

INTERNAL_CDP_PORT=$((CDP_PORT + 1))

# --- Where the browser says it is ---
# A browser in someone's home reports their time zone and their languages. One
# in a container reports UTC and en-US, and next to a home address that is one
# of the mismatches a site's fingerprint check looks for. Chrome takes the time
# zone from TZ, which it inherits. The languages (navigator.languages and the
# Accept-Language header) come from LANGUAGE only when Chrome makes a profile:
# after that it keeps what it chose in the profile's preferences, so
# setup_preferences sets them there too, for the profiles that exist already.
BROWSER_LANGUAGES="${SJS_BROWSER_LANGUAGES:-}"
BROWSER_LANGUAGES="${BROWSER_LANGUAGES// /}"
LANG_TAG='[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*'
if [ -n "$BROWSER_LANGUAGES" ] && ! [[ $BROWSER_LANGUAGES =~ ^$LANG_TAG(,$LANG_TAG)*$ ]]; then
  echo "[Chrome] SJS_BROWSER_LANGUAGES is not a list like nl-NL,nl,en-US,en; Chrome keeps its own"
  BROWSER_LANGUAGES=""
fi
# Exported for setup_preferences, which may run in a shell of Chrome's user.
export BROWSER_LANGUAGES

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

  prefs=$(echo "$prefs" | jq --arg languages "${BROWSER_LANGUAGES:-}" '
    .credentials_enable_service = false |
    .profile.password_manager_enabled = false |
    .profile.exit_type = "Normal" |
    .profile.exited_cleanly = true |
    .session.restore_on_startup = 1 |
    .browser.show_home_button = false |
    if $languages != "" then
      .intl.accept_languages = $languages | .intl.selected_languages = $languages
    else . end
  ')

  echo "$prefs" > "$prefs_file"
  echo "[Chrome] Preferences configured"
}

# --- Session data cleanup (clear tabs but keep cookies/login) ---
cleanup_session_data() {
  local user_data_dir="${1:-$SESSION_DIR}"
  # Local on purpose: a caller's own `dir` would otherwise be this loop's last
  # value afterwards (a shell function sees its caller's variables).
  local dir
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
PROFILES_DIR="/data/sessions/chrome-profiles"

resolve_desired_profile_dir() {
  local dir=""
  if [ -f "$DESIRED_PROFILE_FILE" ]; then
    dir=$(head -c 256 "$DESIRED_PROFILE_FILE" 2>/dev/null | tr -d '\r\n')
  fi
  # One name under chrome-profiles and nothing after it: root makes this
  # directory, so the value may not climb out with a "..".
  if [[ $dir =~ ^/data/sessions/chrome-profiles/profile-[A-Za-z0-9_-]+$ ]]; then
    echo "$dir"
  else
    echo "$SESSION_DIR"
  fi
}

# --- The home network ---
# Whoever steers the live view can type any address, and on a shared device
# that is not only the owner. Chrome runs inside the owner's network, so
# without this their router and the rest of the house opened as from the sofa.
# With BLOCK_HOME_NETWORK=1 the only way out for a page is a small proxy in this
# container, which connects to the internet and to no address in the house
# (HOME_PROXY; home-proxy.ts in the sjs-browser repo). While it is not running,
# nothing loads. chrome-policies/README.md has what was tried.
#
# It runs as "nobody" where the container may switch user: not as root, and not
# as Chrome's user, whose processes are all ended before each launch.
HOME_PROXY="${HOME_PROXY:-/sjs-browser/home-proxy.ts}"
HOME_PROXY_PORT=$((CDP_PORT + 2))
# Where the house is on the internet, which the server tells the runtime. The
# runtime writes it and the proxy reads it, in a directory Chrome can't write to.
SJS_HOME_ADDRESS_FILE=""

start_home_proxy() {
  local dir
  if dir="$(mktemp -d)" && chmod 755 "$dir"; then
    export SJS_HOME_ADDRESS_FILE="$dir/address"
  else
    echo "[Home network] No place to keep the house's own address, so a router's page there stays open. Only this device's owner can open its browser."
  fi
  local as=(setpriv --reuid=nobody --regid=nogroup --clear-groups --no-new-privs)
  "${as[@]}" true 2> /dev/null || as=()
  (
    while true; do
      "${as[@]}" env -i PATH="$PATH" node "$HOME_PROXY" "$HOME_PROXY_PORT" "$SJS_HOME_ADDRESS_FILE" || true
      echo "[Home network] The proxy stopped; pages load again once it is back"
      sleep 1
    done
  ) &
}

# --- Who runs Chrome ---
# Chrome renders pages from anywhere, so it should not be root, not even in a
# container: a hole in the browser then lands on a user who owns nothing but
# the profiles. With CHROME_RUN_AS set, Chrome runs as that user. Everything
# else here (Xvfb, VNC, socat, the tunnel runtime) stays as it was.
#
# It falls back to root, and says so, wherever that cannot work: the user is
# missing from the image, the container may not switch user, or a profile's
# owner cannot be changed at all (a read-only or network volume, or no CHOWN
# capability). A container that is itself not root runs Chrome as whoever it
# is.
#
# One rule keeps the drop from being undone: once a profile is the user's,
# root never writes into it and Chrome never runs as root on it again. A
# browser that was taken over could otherwise leave a link in its profile for
# root to follow at the next launch, or make the profile unwritable to be
# started as root. The one exception is asked for by name: with CHROME_RUN_AS
# empty Chrome runs as root wherever it is pointed (mark_profile_root below).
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

# What a profile directory is to the user Chrome runs as. Prints one of:
#   user    it is the user's (already, or handed over just now)
#   root    it is root's and its owner cannot be changed: nothing in it is
#           the user's, so Chrome may run on it as root, as older images did
#   mixed   part of it is the user's and the rest could not be handed over:
#           neither is safe, Chrome is not started on it
#
# A profile made by an older image is root's. It is handed over once: its
# contents first and the directory itself last, so a directory that is the
# user's is one whose handover finished. Links are never followed, and a
# file with a second hard link is not touched (a link into the profile from
# elsewhere must not hand that other file over too).
profile_state() {
  local dir="$1" parent
  parent=$(dirname "$dir")
  # A parent the user can write is the user's ground: root makes and hands
  # over nothing there.
  if "${CHROME_AS[@]}" test -w "$parent" 2> /dev/null; then
    "${CHROME_AS[@]}" mkdir -p "$dir" 2> /dev/null
    echo user
    return
  fi
  if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then mkdir -p "$dir"; fi
  if [ -L "$dir" ] || [ ! -d "$dir" ]; then
    echo mixed
    return
  fi
  if [ "$(stat -c %U "$dir")" = "$CHROME_RUN_AS" ]; then
    echo user
    return
  fi
  find "$dir" -mindepth 1 -depth \( -type d -o -type l -o -links 1 \) \! -user "$CHROME_RUN_AS" \
    -exec chown -h "$CHROME_RUN_AS:$CHROME_GROUP" {} + 2> /dev/null
  if [ -z "$(find "$dir" -mindepth 1 \! -user "$CHROME_RUN_AS" -print -quit 2> /dev/null)" ] \
    && chown -h "$CHROME_RUN_AS:$CHROME_GROUP" "$dir" 2> /dev/null; then
    echo user
  elif [ -z "$(find "$dir" -user "$CHROME_RUN_AS" -print -quit 2> /dev/null)" ]; then
    echo root
  else
    echo mixed
  fi
}

# Chrome is about to run as root on this profile (SJS_CHROME_ROOT=1, or a
# container that may not switch user). If the profile was the user's, the
# files root makes in it from now on are not, and a later launch as the user
# could not write them. So the directory itself goes back to root first. That
# is what profile_state reads as "not handed over", and the next launch as the
# user hands the whole profile over again, by its own careful rules.
mark_profile_root() {
  local profile="$1"
  if [ -d "$profile" ] && [ ! -L "$profile" ] && [ "$(stat -c %u "$profile")" != "0" ]; then
    chown -h 0:0 "$profile" 2> /dev/null || true
  fi
}

# All profiles belong to the one user Chrome runs as, so whoever got Chrome to
# open a file could read the sign-ins in another account's. While Chrome runs on
# one profile, the others are root's and closed: only the directory itself
# changes hands, and profile_state gives it back at its next launch. Nothing of
# the user's is running here (the supervisor ends it all first), and the
# directory above is root's, so the name cannot be swapped underneath.
lock_other_profiles() {
  local current="$1" dir
  for dir in "$SESSION_DIR" "$PROFILES_DIR"/profile-*; do
    if [ "$dir" = "$current" ] || [ -L "$dir" ] || [ ! -d "$dir" ]; then continue; fi
    if "${CHROME_AS[@]}" test -w "$(dirname "$dir")" 2> /dev/null; then continue; fi
    if chown -h 0:0 "$dir" 2> /dev/null; then chmod 700 "$dir" 2> /dev/null || true; fi
  done
  return 0
}

# Whether that works here, tried on a directory of its own: a network volume can
# refuse to change owners, and a container may not switch user.
profiles_can_be_locked() {
  local probe="$PROFILES_DIR/.lock-probe" closed=1
  [ ${#CHROME_AS[@]} -gt 0 ] || return 1
  mkdir -p "$PROFILES_DIR" 2> /dev/null || return 1
  if "${CHROME_AS[@]}" test -w "$PROFILES_DIR" || "${CHROME_AS[@]}" test -w "$(dirname "$PROFILES_DIR")"; then
    return 1
  fi
  rm -rf "$probe"
  mkdir "$probe" && chown -h "$CHROME_RUN_AS:$CHROME_GROUP" "$probe" 2> /dev/null \
    && "${CHROME_AS[@]}" ls "$probe" > /dev/null 2>&1 \
    && chown -h 0:0 "$probe" 2> /dev/null && chmod 700 "$probe" \
    && ! "${CHROME_AS[@]}" ls "$probe" > /dev/null 2>&1 \
    && closed=0
  rm -rf "$probe"
  return "$closed"
}

# What the last launch left outside its profile: temporary files, and whatever
# Chrome keeps in its user's home. The next one may be another person's.
clear_leftovers() {
  find /tmp /var/tmp /dev/shm /run/lock -xdev -mindepth 1 -user "$CHROME_RUN_AS" -delete 2> /dev/null
  find "$CHROME_HOME" -xdev -mindepth 1 -delete 2> /dev/null
  return 0
}

# End everything Chrome's user has running, and see it gone: one that starts
# another while it is being ended would be missed by a single try.
end_chromes_processes() {
  local _
  for _ in $(seq 50); do
    pkill -KILL -u "$CHROME_RUN_AS" 2> /dev/null || return 0
    sleep 0.1
  done
  return 1
}

# The per-launch preparation, run as whoever runs this launch. As the user it
# goes through a shell of the user's own: root does not open a file in a
# directory the user controls.
prepare_profile() {
  local profile="$1"
  shift
  if [ $# -eq 0 ]; then
    setup_preferences "$profile"
    cleanup_session_data "$profile"
    cleanup_locks "$profile"
  else
    # shellcheck disable=SC2016 # the inner shell expands these, not this one
    "$@" bash -c "$(declare -f setup_preferences cleanup_session_data cleanup_locks)"'
      setup_preferences "$1"; cleanup_session_data "$1"; cleanup_locks "$1"' prepare "$profile"
  fi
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
  if [ -n "$PROBE_DIR" ]; then "${CHROME_AS[@]}" rm -rf "$PROBE_DIR"; fi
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
#
# The clipboard, so a viewer can paste into Chrome (oss lib/vnc/VncView.svelte):
#
# X11VNC_AVOID_WINDOWS=never: x11vnc only starts exchanging the clipboard with
# viewers once one has stayed connected for 45 seconds without a window
# manager, in case a login screen is still up (guess_dm_gone() in its
# xevents.c). Each new connection restarts the count. Without it, text pasted
# into the live view never reached Chrome: a view is rarely open that long,
# and this display has no login screen to wait for.
#
# -nosetclipboard: x11vnc takes CLIPBOARD once and afterwards only swaps the
# text it hands out, and Chrome keeps what it read until CLIPBOARD changes
# owner, so every paste after the first pasted the first text again. x11vnc
# still writes each text it receives to CUT_BUFFER0, and the bridge below
# (2c) takes CLIPBOARD with it in a new process each time.
#
# -rfbportv6 and -listenv6: -listen says where it listens on IPv4 only. Without
# these x11vnc also takes port 5900 on every IPv6 address of the container,
# whatever port and address it was given.
#
# -noremote and -novncconnect: x11vnc otherwise takes commands from any program
# on the screen it shows, through a property of the X display. Chrome is one,
# and x11vnc runs as root, outside the proxy that keeps pages off the home
# network: as Chrome's user, one command had it connect to another machine
# (tried). Its help calls these the default, but the Ubuntu package has them on.
X11VNC_AVOID_WINDOWS=never x11vnc -display :99 \
  -rfbport "$VNC_PORT" \
  -listen "${VNC_BIND_ADDR:-0.0.0.0}" \
  -rfbportv6 "$VNC_PORT" \
  -listenv6 ::1 \
  -noremote \
  -novncconnect \
  -N -forever \
  -passwd "${VNC_PASSWORD:-secret}" \
  -shared \
  -noxdamage \
  -nosetclipboard \
  2>/dev/null &
# shellcheck disable=SC2034 # exported to the sourcing entrypoint (see the header)
VNC_PID=$!
sleep 1
echo "[VNC] Started on port $VNC_PORT (${VNC_BIND_ADDR:-0.0.0.0})"

# 2b. A second VNC server for a client on the network, when the entrypoint
# asks for one. It has a port and a password of its own, so the first can
# stay where only this container reaches it.
if [ -n "${VNC_LAN_PASSWORD:-}" ]; then
  X11VNC_AVOID_WINDOWS=never x11vnc -display :99 \
    -rfbport "${VNC_LAN_PORT:-5901}" \
    -listen 0.0.0.0 \
    -rfbportv6 "${VNC_LAN_PORT:-5901}" \
    -listenv6 ::1 \
    -noremote \
    -novncconnect \
    -forever \
    -passwd "$VNC_LAN_PASSWORD" \
    -shared \
    -noxdamage \
    -nosetclipboard \
    2>/dev/null &
  sleep 1
  echo "[VNC] Network view started on port ${VNC_LAN_PORT:-5901}"
fi

# 2c. The clipboard bridge (see 2). xprop prints a line whenever CUT_BUFFER0
# changes, and each time a new xclip takes CLIPBOARD with its text and serves
# it to Chrome; the previous one exits when it loses CLIPBOARD. The viewer
# waits a moment between the text and Ctrl+V for this to happen. It restarts
# if xprop goes away, and it is not one of the processes the entrypoint
# watches: without it only pasting breaks.
(
  while true; do
    xprop -root -spy CUT_BUFFER0 2>/dev/null | while read -r _; do
      xclip -o -selection buffer-cut 2>/dev/null | xclip -i -selection clipboard 2>/dev/null
    done
    sleep 1
  done
) &
echo "[VNC] Clipboard bridge started"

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
  # WebGL drawn on the CPU (SwiftShader), as a page sees on a machine without
  # a usable GPU. With no WebGL at all (--disable-gpu, as this was) a browser
  # looks like a server to a site's fingerprint check: Amazon's sign-in
  # blocked one for it. Pages themselves are still composited without GL,
  # which is what kept Chrome's software GL from burning a core when idle, so
  # it costs CPU only while a page draws with WebGL. Measured in a container
  # on 4 cores: idle and a news site the same as before (0.6% and 1.7%), a
  # WebGL animation 15%.
  --use-angle=swiftshader
  --enable-unsafe-swiftshader
  --disable-gpu-compositing
  # Prevent timer/renderer throttling that causes CDP WebSocket hangs
  --disable-background-timer-throttling
  --disable-renderer-backgrounding
  --disable-backgrounding-occluded-windows
  --disable-ipc-flooding-protection
  # WebUIOmniboxPopup: Chrome 159 draws the list under the address bar as a page
  # of its own. Over CDP it looks like a tab, says it is closed and stays, and
  # an import that closes the tabs it finds waited for it until it was stopped.
  "--disable-features=CalculateNativeWinOcclusion,WebUIOmniboxPopup"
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

# Where pages go out. "<-loopback>": also for 127.x.y.z and 169.254.x.y, which
# Chrome otherwise connects to by itself, whatever the proxy.
HOME_NETWORK_CLOSED=0
if [ -n "$SJS_PROXY_URL" ]; then
  # Every request goes to that proxy. What it reaches is not known here: it may
  # be in the house itself. So the browser stays its owner's (below).
  CHROME_ARGS=(--proxy-server="$SJS_PROXY_URL" --proxy-bypass-list="<-loopback>" "${CHROME_ARGS[@]}")
  echo "[Chrome] Using proxy: $SJS_PROXY_URL"
  echo "[Chrome] With a proxy of your own only this device's owner can open its browser: it may lead into the home network"
elif [ "${BLOCK_HOME_NETWORK:-}" = "1" ]; then
  start_home_proxy
  CHROME_ARGS+=(--proxy-server="socks5://127.0.0.1:$HOME_PROXY_PORT" --proxy-bypass-list="<-loopback>")
  if [ -n "$SJS_HOME_ADDRESS_FILE" ]; then HOME_NETWORK_CLOSED=1; fi
fi

# For the runtime, which tells the server: may someone else than the owner be
# given this browser? Only where a page can't reach the house and nobody can
# read another account's profile.
export SJS_BROWSER_KEEPS_APART=0
if [ "$HOME_NETWORK_CLOSED" = "1" ] && profiles_can_be_locked; then
  SJS_BROWSER_KEEPS_APART=1
elif [ "$HOME_NETWORK_CLOSED" = "1" ]; then
  echo "[Chrome] The profiles can't be closed off from each other here (Chrome runs as root, or the owner of files in /data/sessions can't be changed). Only this device's owner can open its browser."
fi

# Chrome's environment: the container's, without the keys that are for the
# runtime. A page that got out of Chrome (more so where it runs without its
# sandbox) could otherwise read the device key from its own environment.
CHROME_ENV=(env -u SJS_API_TOKEN -u SJS_ENROL_TOKEN -u SJS_VNC_PASSWORD)
if [ -n "$BROWSER_LANGUAGES" ]; then
  BROWSER_LANGUAGE_LIST="${BROWSER_LANGUAGES//-/_}"
  CHROME_ENV+=(LANGUAGE="${BROWSER_LANGUAGE_LIST//,/:}")
  echo "[Chrome] Languages: $BROWSER_LANGUAGES"
fi
echo "[Chrome] Time zone: ${TZ:-UTC}"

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
    # Who runs this launch: the user, on a profile that is theirs. Root, with
    # the sandbox off as root needs it, only where there is no user or the
    # profile is wholly root's and cannot be handed over.
    RUN_AS=("${CHROME_AS[@]}")
    RUN_SANDBOX=("${CHROME_SANDBOX_ARGS[@]}")
    if [ ${#CHROME_AS[@]} -gt 0 ]; then
      # Nothing of the user's outlives a launch: a process left behind by the
      # last browser must not be at work in a profile while it is prepared.
      if ! end_chromes_processes; then
        echo "[Chrome] ERROR: processes of $CHROME_RUN_AS do not end. Chrome is not started beside them."
        sleep 10
        continue
      fi
      clear_leftovers
      lock_other_profiles "$UDD"
      case "$(profile_state "$UDD")" in
        user) ;;
        root)
          echo "[Chrome] WARNING: the owner of $UDD cannot be changed (a read-only or network volume, or no CHOWN capability?); this launch runs as root"
          RUN_AS=()
          RUN_SANDBOX=(--no-sandbox)
          ;;
        *)
          echo "[Chrome] ERROR: $UDD is only partly $CHROME_RUN_AS's and the rest cannot be handed over. Chrome is not started on it. On the host: chown -R 10001:10001 that folder (or remove it; the account signs in again)."
          sleep 10
          continue
          ;;
      esac
    elif [ "$CHROME_IS_ROOT" = "1" ]; then
      mark_profile_root "$UDD"
    elif [ -e "$UDD" ] && [ ! -w "$UDD" ]; then
      # A start as root closed it, or made it.
      echo "[Chrome] ERROR: $UDD is not writable for uid $(id -u), which this container runs as. Chrome is not started on it. The sign-ins in it are still there: run the container as root again, or on the host: chown -R $(id -u) that folder."
      sleep 10
      continue
    fi
    prepare_profile "$UDD" "${RUN_AS[@]}"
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
    "${RUN_AS[@]}" "${CHROME_ENV[@]}" google-chrome-stable "${RUN_SANDBOX[@]}" "${CHROME_ARGS[@]}" --user-data-dir="$UDD" about:blank \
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
