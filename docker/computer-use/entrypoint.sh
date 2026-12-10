#!/bin/sh
# Bring up the display and the window manager, then stay alive on the display server. If the display
# dies the container exits, so the provider sees a stopped desktop instead of a half-working one.
set -eu

DISPLAY="${DISPLAY:-:99}"
SCREEN_GEOMETRY="${SCREEN_GEOMETRY:-1280x800x24}"
export DISPLAY

# -noreset: by default Xvfb resets when its last client disconnects, so a client that connects just
# after the readiness probe below (the window manager, an app) could find no display.
Xvfb "$DISPLAY" -screen 0 "$SCREEN_GEOMETRY" -nolisten tcp -ac -br -noreset >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

i=0
until xdpyinfo >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 500 ]; then
    echo "omega-desktop: the display did not start" >&2
    cat /tmp/xvfb.log >&2 || true
    exit 1
  fi
  sleep 0.02
done

jwm >/tmp/jwm.log 2>&1 &

# Wait for the window manager to claim the screen (EWMH _NET_SUPPORTING_WM_CHECK), so the first app
# the agent opens gets a frame and the focus.
i=0
until xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q "window id"; do
  i=$((i + 1))
  if [ "$i" -gt 500 ]; then
    echo "omega-desktop: the window manager did not start" >&2
    cat /tmp/jwm.log >&2 || true
    exit 1
  fi
  sleep 0.02
done

# While an app window is open the wallpaper has no hint (the watcher swaps it, and swaps it back when the last window closes).
# The empty desktop's first frame is the wallpaper JWM draws; the watcher only acts on a change.
omega-window-background >/tmp/window-background.log 2>&1 &

# The provider waits for this file before it reports the desktop ready.
touch /tmp/omega-desktop-ready
echo "omega-desktop: ready on $DISPLAY ($SCREEN_GEOMETRY)"
wait "$XVFB_PID"
