#!/usr/bin/env bash
# Bring up the display → VNC → browser chain, in order, and keep the container alive on the browser process.
# Xvfb, x11vnc, websockify, and headful Chromium all run unprivileged as `omega-chromium` using per-boot
# xauth MIT-MAGIC-COOKIE-1 auth (never `-ac`). Only the authenticating CDP token bridge runs as root to
# read the write-once root-only tmpfs credential at `/run/omega-cdp/token`.
# The daemon publishes 6080 (noVNC) + 9222 (CDP) to host loopback and reverse-proxies them token-gated.
# The bridge exits closed on missing credentials or an ambiguous network interface.
set -euo pipefail
umask 077

DISPLAY="${DISPLAY:-:99}"
SCREEN_GEOMETRY="${SCREEN_GEOMETRY:-1440x900x24}"
# Chromium listens only on the internal loopback port. The root bridge waits for Core's exec-stdin token
# in the mandatory private tmpfs, then authenticates each connection on the published CDP_PORT.
CDP_PORT="${CDP_PORT:-9222}"
CDP_INTERNAL="${CDP_INTERNAL:-9333}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_PORT="${NOVNC_PORT:-6080}"
START_URL="${START_URL:-about:blank}"

CHROMIUM_HOME="/home/omega-chromium"
XAUTHORITY="${CHROMIUM_HOME}/.Xauthority"
VNC_DIR="${CHROMIUM_HOME}/.vnc"
VNC_PASSWD_FILE="${VNC_DIR}/passwd"
CHROMIUM_UID="$(id -u omega-chromium)"
CHROMIUM_GID="$(id -g omega-chromium)"

log() { echo "[browser-takeover] $*"; }
as_chromium() {
  setpriv --reuid="${CHROMIUM_UID}" --regid="${CHROMIUM_GID}" --clear-groups -- "$@"
}

# Refuse settings that could change the CDP posture through the browser's final argument.
for port in "${CDP_PORT}" "${CDP_INTERNAL}"; do
  case "${port}" in ''|*[!0-9]*) log "FATAL: invalid CDP port"; exit 1 ;; esac
  if [ "${#port}" -gt 5 ] || [ "${port}" -lt 1 ] || [ "${port}" -gt 65535 ]; then
    log "FATAL: invalid CDP port"; exit 1
  fi
done
case "${START_URL}" in
  about:blank|http://?*|https://?*) ;;
  *) log "FATAL: invalid start URL"; exit 1 ;;
esac
case "${START_URL}" in *[[:space:]]*) log "FATAL: invalid start URL"; exit 1 ;; esac

# 1) Virtual X display running unprivileged as omega-chromium with per-boot xauth cookie auth (no -ac).
#    -nolisten tcp: no X-over-TCP; the display is reachable only via the local socket with the xauth cookie.
XAUTH_COOKIE="$(node -e "process.stdout.write(require('node:crypto').randomBytes(16).toString('hex'))")"
printf 'add %s . %s\n' "${DISPLAY}" "${XAUTH_COOKIE}" \
  | as_chromium bash -ceu 'umask 077; rm -f "$1"; touch "$1"; chmod 0600 "$1"; xauth -f "$1" source -' _ "${XAUTHORITY}"
unset XAUTH_COOKIE

log "starting Xvfb on ${DISPLAY} (${SCREEN_GEOMETRY}) as omega-chromium with xauth cookie auth"
as_chromium env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="${CHROMIUM_HOME}" XAUTHORITY="${XAUTHORITY}" \
  Xvfb "${DISPLAY}" -screen 0 "${SCREEN_GEOMETRY}" -nolisten tcp -auth "${XAUTHORITY}" &
XVFB_PID=$!

# Wait for the display to accept authenticated connections before launching anything that needs it.
for i in $(seq 1 50); do
  if as_chromium env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="${CHROMIUM_HOME}" XAUTHORITY="${XAUTHORITY}" \
    xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
  if [ "$i" -eq 50 ]; then log "FATAL: Xvfb never came up"; exit 1; fi
done
log "Xvfb ready"

# 2) x11vnc over that display as omega-chromium, loopback only, ALWAYS password-protected (never -nopw).
#    Standard RFB VNCAuth uses up to 8 bytes (DES challenge-response): validate configured VNC_PASSWORD
#    (>= 8 non-whitespace characters) and warn if longer than 8 bytes. Write the password via stdin into
#    the private 0700 VNC directory under umask 077 (never in /tmp or process argv) and pass
#    `-passwdfile rm:<file>` so x11vnc unlinks it immediately after reading.
if [ -n "${VNC_PASSWORD:-}" ]; then
  if [ -z "${VNC_PASSWORD//[[:space:]]/}" ] || [ "${#VNC_PASSWORD}" -lt 8 ]; then
    log "FATAL: VNC_PASSWORD must be at least 8 non-whitespace characters (RFB VNCAuth uses the first 8 bytes)"
    exit 1
  fi
  if [ "${#VNC_PASSWORD}" -gt 8 ]; then
    log "WARN: VNC_PASSWORD exceeds 8 bytes; standard RFB VNCAuth authenticates only the first 8 bytes"
  fi
  VNC_AUTH_CONFIGURED=1
  printf '%s\n' "${VNC_PASSWORD}" \
    | as_chromium bash -ceu 'umask 077; rm -f "$1"; cat > "$1"; chmod 0600 "$1"' _ "${VNC_PASSWD_FILE}"
else
  VNC_AUTH_CONFIGURED=0
  # Generate an 8-character alphanumeric password (62^8 ≈ 47.6 bits, full 8-byte RFB keyspace).
  node -e 'const c=require("node:crypto"),a="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";let s="";while(s.length<8){const b=c.randomBytes(1)[0];if(b<248)s+=a[b%62];}process.stdout.write(s+"\n");' \
    | as_chromium bash -ceu 'umask 077; rm -f "$1"; cat > "$1"; chmod 0600 "$1"' _ "${VNC_PASSWD_FILE}"
fi
unset VNC_PASSWORD
log "starting x11vnc on 127.0.0.1:${VNC_PORT} as omega-chromium (password auth required)"
as_chromium env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="${CHROMIUM_HOME}" XAUTHORITY="${XAUTHORITY}" \
  x11vnc -display "${DISPLAY}" -auth "${XAUTHORITY}" -rfbport "${VNC_PORT}" -localhost -forever -shared -noxdamage -passwdfile "rm:${VNC_PASSWD_FILE}" -quiet &
VNC_PID=$!

# 3) websockify + noVNC static client running unprivileged as omega-chromium: RFB(5900) → WebSocket(6080).
#    Fail-closed by default: bind container loopback (127.0.0.1) unless VNC_PASSWORD is
#    explicitly configured (or NOVNC_BIND is overridden), preventing unauthenticated
#    host/external exposure on port 6080.
if [ -n "${NOVNC_BIND:-}" ]; then
  WS_BIND="${NOVNC_BIND}"
elif [ "${VNC_AUTH_CONFIGURED}" = "1" ]; then
  WS_BIND="0.0.0.0"
else
  WS_BIND="127.0.0.1"
fi
log "starting websockify/noVNC on ${WS_BIND}:${NOVNC_PORT} → 127.0.0.1:${VNC_PORT} as omega-chromium"
as_chromium env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="${CHROMIUM_HOME}" \
  websockify --web=/usr/share/novnc "${WS_BIND}:${NOVNC_PORT}" "127.0.0.1:${VNC_PORT}" &
WS_PID=$!

# 4) Headful Chromium on the display, with CDP on its internal loopback socket only.
#    Flags: container-safe sandbox posture + a real headful window sized to the display. Playwright's bundled
#    Chromium lives at a stable path in this base image.
CHROME_BIN="$(node -e "console.log(require('playwright-core').chromium.executablePath())" 2>/dev/null || true)"
if [ -z "${CHROME_BIN}" ] || [ ! -x "${CHROME_BIN}" ]; then
  CHROME_BIN="$(ls /ms-playwright/chromium-*/chrome-linux/chrome 2>/dev/null | head -1 || true)"
fi
if [ -z "${CHROME_BIN}" ] || [ ! -x "${CHROME_BIN}" ]; then
  log "FATAL: could not locate the Chromium binary"; exit 1
fi
log "launching Chromium as omega-chromium"

# 5) The root-owned token bridge never forwards unauthenticated bytes or inherits the parent environment.
env -i PATH=/usr/local/bin:/usr/bin:/bin CDP_PORT="${CDP_PORT}" CDP_INTERNAL="${CDP_INTERNAL}" \
  node /usr/local/lib/omega-browser-takeover/cdp-token-bridge.mjs &

# --no-first-run/--no-default-browser-check: no onboarding chrome. --start-maximized fills the display.
exec setpriv --reuid="${CHROMIUM_UID}" --regid="${CHROMIUM_GID}" --clear-groups -- \
  env -i DISPLAY="${DISPLAY}" XAUTHORITY="${XAUTHORITY}" HOME="${CHROMIUM_HOME}" PATH=/usr/local/bin:/usr/bin:/bin LANG=C.UTF-8 \
  "${CHROME_BIN}" \
  --remote-debugging-port="${CDP_INTERNAL}" \
  --remote-debugging-address=127.0.0.1 \
  --no-first-run \
  --no-default-browser-check \
  --no-sandbox \
  --disable-dev-shm-usage \
  --disable-gpu \
  --start-maximized \
  --window-position=0,0 \
  --window-size=1440,900 \
  --user-data-dir="${CHROMIUM_HOME}/chrome-profile" \
  "${START_URL}"
