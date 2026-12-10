# Omega VNC browser take-over container.
#
# A per-session dedicated browser+display container: a REAL headful Chromium on a
# virtual X display, streamed to the operator over noVNC (VNC-over-WebSocket), while the agent drives the
# SAME Chromium over CDP (--remote-debugging-port). Chromium CDP binds LOOPBACK; the authenticating bridge
# binds the dedicated container interface. The daemon publishes noVNC/CDP loopback-only on the host.
#
#   :99   Xvfb virtual display               (never reaches a real screen — VNC is the only view)
#   9222  Chromium CDP  (remote debugging)   → the AGENT attaches via Playwright connectOverCDP
#   5900  x11vnc (RFB, loopback)             → the raw VNC server over the Xvfb display
#   6080  websockify + noVNC static          → the HUMAN's browser view (RFB-over-WebSocket + vnc.html)
#
# Base: Playwright's image ships a known-good Chromium + all its system libs + fonts, which removes the single
# biggest source of headful-Chromium-in-a-container breakage. We add only the display/VNC layer on top.
FROM mcr.microsoft.com/playwright:v1.49.0-jammy

# Non-interactive apt: without this, tzdata (pulled in transitively) opens a "Geographic area:" prompt that
# hangs the build forever on a TTY-less builder. TZ pins the zone so tzdata configures silently.
ENV DEBIAN_FRONTEND=noninteractive \
    TZ=Etc/UTC

# Xvfb (virtual framebuffer), x11vnc (RFB server over it), websockify + noVNC (RFB→WebSocket + the web client),
# and a couple of small X utilities. novnc/websockify come from apt on jammy so the image stays reproducible.
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      novnc \
      websockify \
      util-linux \
      x11-utils \
      xauth \
      dumb-init \
    && rm -rf /var/lib/apt/lists/*

# noVNC ships its client under /usr/share/novnc; expose vnc.html as the index so /vnc.html and / both work.
RUN ln -sf /usr/share/novnc/vnc.html /usr/share/novnc/index.html

ENV DISPLAY=:99 \
    SCREEN_GEOMETRY=1440x900x24 \
    CDP_PORT=9222 \
    VNC_PORT=5900 \
    NOVNC_PORT=6080 \
    # A blank START_URL keeps the browser on about:blank until the agent/operator navigates.
    START_URL=about:blank

USER root
COPY cdp-token-bridge.mjs accept-cdp-token /usr/local/lib/omega-browser-takeover/
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN useradd --system --create-home --home-dir /home/omega-chromium --shell /usr/sbin/nologin omega-chromium \
    && mkdir -p /home/omega-chromium/.vnc /tmp/.X11-unix \
    && chown -R omega-chromium:omega-chromium /home/omega-chromium \
    && chmod 0700 /home/omega-chromium /home/omega-chromium/.vnc \
    && chmod 1777 /tmp/.X11-unix \
    && chown root:root /usr/local/lib/omega-browser-takeover/accept-cdp-token \
    && chmod 0700 /usr/local/lib/omega-browser-takeover/accept-cdp-token \
    && chmod 0644 /usr/local/lib/omega-browser-takeover/cdp-token-bridge.mjs \
    && chmod +x /usr/local/bin/entrypoint.sh

# noVNC (human view) + CDP (agent). Only these are ever published to the host (loopback), never 5900 raw.
EXPOSE 6080 9222

# dumb-init reaps the Xvfb/x11vnc/websockify/chromium children cleanly on stop.
ENTRYPOINT ["dumb-init", "--"]
CMD ["/usr/local/bin/entrypoint.sh"]
