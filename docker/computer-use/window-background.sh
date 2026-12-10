#!/bin/sh
# Swap the root wallpaper while an app window is open: the wallpaper with the hint when no window is open (what JWM draws at start),
# the same wallpaper without the hint while any window is. Event driven: xprop prints the window manager's client list now and on every
# change, so the watcher sleeps between changes. It acts only when the state changes, so the first frame is untouched.
set -eu

DIR=/usr/local/share/omega
state=empty
xprop -spy -root _NET_CLIENT_LIST 2>/dev/null | while IFS= read -r line; do
  case "$line" in
    *0x*) want=busy ;;
    *) want=empty ;;
  esac
  [ "$want" != "$state" ] || continue
  if [ "$want" = busy ]; then feh --no-fehbg --bg-scale "$DIR/wallpaper-bare.png"; else feh --no-fehbg --bg-scale "$DIR/wallpaper.png"; fi
  state=$want
done
