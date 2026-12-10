// When a Chromium attached over CDP can hold allowedOrigins with WebRTC on: its command line, read as Chromium reads
// it (an unreadable one is attached-chromium-boundary.test.ts's). One case per property; no browser.
import { describe, expect, it } from "vitest";

import { WEBKIT_WEBRTC_REFUSAL, attachedChromiumWebRtcRefusal } from "./webrtc-boundary.js";

const CHROME = "/opt/chromium/chrome";
const SWITCH = "--webrtc-ip-handling-policy=disable_non_proxied_udp";
// The headless shell honours only this name, the full Chromium only the first: the provider cannot tell them apart.
const FORCE = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
const NEEDS = `Start the browser with ${SWITCH} and ${FORCE}.`;
const BECAUSE = "so a page's WebRTC could send UDP to a host outside allowedOrigins (the full Chromium honours the first name, the headless shell the --force- one).";

describe("attachedChromiumWebRtcRefusal", () => {
  it("accepts a Chromium started with the proxy-only WebRTC policy under both names", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--enable-automation", SWITCH, FORCE, "about:blank"])).toBeUndefined();
  });

  it("accepts the one-dash form and takes the last of a repeated switch, as Chromium does", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--webrtc-ip-handling-policy=default", "-webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=default", "-force-webrtc-ip-handling-policy=disable_non_proxied_udp"])).toBeUndefined();
  });

  it("refuses a Chromium started without either switch, naming both", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--enable-automation", "--remote-debugging-port=9222"])).toBe(
      `allowedOrigins cannot be enforced on this Chromium attached over CDP: it was started without ${SWITCH} and without ${FORCE}, ${BECAUSE} ${NEEDS}`
    );
  });

  it("refuses the unprefixed switch alone, which the headless shell ignores", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--enable-automation", SWITCH])).toBe(
      `allowedOrigins cannot be enforced on this Chromium attached over CDP: it was started without ${FORCE}, ${BECAUSE} ${NEEDS}`
    );
  });

  it("refuses the --force- switch alone, which the full Chromium ignores", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--enable-automation", FORCE])).toBe(
      `allowedOrigins cannot be enforced on this Chromium attached over CDP: it was started without ${SWITCH}, ${BECAUSE} ${NEEDS}`
    );
  });

  it("refuses another policy, a last switch that undoes it, and a switch after a bare --", () => {
    expect(attachedChromiumWebRtcRefusal([CHROME, "--webrtc-ip-handling-policy=default_public_interface_only", FORCE])).toBe(
      "allowedOrigins cannot be enforced on this Chromium attached over CDP: it was started with " +
        `--webrtc-ip-handling-policy=default_public_interface_only instead of ${SWITCH}, ${BECAUSE} ${NEEDS}`
    );
    expect(attachedChromiumWebRtcRefusal([CHROME, SWITCH, FORCE, "--force-webrtc-ip-handling-policy=default"])).toMatch(
      /started with --force-webrtc-ip-handling-policy=default instead of --force-webrtc-ip-handling-policy=disable_non_proxied_udp, /u
    );
    expect(attachedChromiumWebRtcRefusal([CHROME, SWITCH, "--", FORCE])).toMatch(/started without --force-webrtc-ip-handling-policy=disable_non_proxied_udp, /u);
  });

  it("does not read the program path as a switch", () => {
    expect(attachedChromiumWebRtcRefusal([SWITCH, FORCE])).toMatch(/started without /u);
  });
});

describe("WEBKIT_WEBRTC_REFUSAL", () => {
  it("names why WebKit cannot hold allowedOrigins and what to use instead", () => {
    expect(WEBKIT_WEBRTC_REFUSAL).toBe(
      "allowedOrigins cannot be enforced on WebKit: its pages can create an RTCPeerConnection, whose UDP traffic no proxy " +
        "carries, and WebKit has no setting that limits WebRTC to proxied connections. Use Chromium or Firefox."
    );
  });
});
