// When a Chromium attached over CDP can hold allowedOrigins: the WebRTC policy under both names and one proxy for
// every host (so a page's WebTransport cannot leave directly), read from its command line or, when that cannot be
// read, from the launch arguments its embedding host vouches for. One case per property; no browser.
import { describe, expect, it } from "vitest";

import {
  ATTACHED_CHROMIUM_UNREADABLE_REFUSAL,
  LAUNCH_ARGS_ATTESTATION_TYPE_ERROR,
  attachedChromiumRefusal,
  attestedLaunchArgs,
  chromiumProxyProblem
} from "./attached-chromium-boundary.js";

const CHROME = "/opt/chromium/chrome";
const WEBRTC = ["--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];
const PROXY = ["--proxy-server=http://127.0.0.1:3128", "--proxy-bypass-list=<-loopback>"];
const PREFIX = "allowedOrigins cannot be enforced on this Chromium attached over CDP: ";
const BECAUSE =
  "so a page's WebTransport session could send QUIC over UDP to a host outside allowedOrigins (Chromium opens " +
  "WebTransport only over a direct connection, and --disable-quic does not stop it). Start the browser with " +
  "--proxy-server=<proxy> and --proxy-bypass-list=<-loopback>, and without --no-proxy-server, --proxy-pac-url or " +
  "--proxy-auto-detect.";
const SECRET = ["proxy", "pass", "fixture"].join("-");

describe("chromiumProxyProblem", () => {
  it("accepts one http or https proxy for every host, loopback included, in either dash form", () => {
    for (const server of ["http://127.0.0.1:3128", "127.0.0.1:3128", "https://proxy.internal:443", "http://[::1]:3128/"]) {
      expect(chromiumProxyProblem([`--proxy-server=${server}`, "--proxy-bypass-list=<-loopback>"])).toBeUndefined();
    }
    expect(chromiumProxyProblem(["-proxy-server=http://127.0.0.1:3128", "-proxy-bypass-list= <-loopback> "])).toBeUndefined();
  });

  it("refuses a browser started without a proxy, naming both switches", () => {
    expect(chromiumProxyProblem([])).toBe(`it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${BECAUSE}`);
  });

  it("refuses a proxy that loopback hosts bypass, as Chromium's default bypass rule does", () => {
    expect(chromiumProxyProblem([PROXY[0]!])).toBe(`it was started without --proxy-bypass-list=<-loopback>, ${BECAUSE}`);
    expect(chromiumProxyProblem([PROXY[0]!, "--proxy-bypass-list="])).toBe(`it was started without --proxy-bypass-list=<-loopback>, ${BECAUSE}`);
  });

  it("refuses any other bypass rule, which sends that host's connections direct", () => {
    for (const rules of ["<-loopback>;10.0.0.0/8", "<-loopback>,*.internal", "*", "<local>"]) {
      expect(chromiumProxyProblem([PROXY[0]!, `--proxy-bypass-list=${rules}`])).toBe(
        `it was started with a --proxy-bypass-list other than <-loopback>, ${BECAUSE}`
      );
    }
  });

  it("refuses the switches the full Chromium prefers to --proxy-server, each by name", () => {
    expect(chromiumProxyProblem([...PROXY, "--no-proxy-server"])).toBe(`it was started with --no-proxy-server, ${BECAUSE}`);
    expect(chromiumProxyProblem([...PROXY, "--proxy-pac-url=data:,x", "--proxy-auto-detect"])).toBe(
      `it was started with --proxy-pac-url and with --proxy-auto-detect, ${BECAUSE}`
    );
  });

  it("refuses a --proxy-server that is not one http or https proxy, without quoting it", () => {
    for (const server of ["", "direct://", "DIRECT://", "http://", "http=127.0.0.1:3128", "127.0.0.1:3128;127.0.0.1:3129", "127.0.0.1:3128,direct://", "quic://127.0.0.1:443", `socks5://user:${SECRET}@127.0.0.1:1080`]) {
      const problem = chromiumProxyProblem([`--proxy-server=${server}`, "--proxy-bypass-list=<-loopback>"]);
      expect(problem).toBe(`it was started with a --proxy-server that is not one http or https proxy, ${BECAUSE}`);
      expect(problem).not.toContain(SECRET);
    }
  });

  it("takes the last of a repeated switch and stops at a bare --, as Chromium does", () => {
    expect(chromiumProxyProblem(["--proxy-server=direct://", ...PROXY])).toBeUndefined();
    expect(chromiumProxyProblem([...PROXY, "--proxy-server=direct://"])).toMatch(/^it was started with a --proxy-server that is not one /u);
    expect(chromiumProxyProblem(["--", ...PROXY])).toMatch(/^it was started without --proxy-server and without /u);
  });
});

describe("attachedChromiumRefusal", () => {
  it("accepts a command line with the WebRTC policy under both names and one proxy for every host", () => {
    expect(attachedChromiumRefusal([CHROME, "--enable-automation", ...WEBRTC, ...PROXY, "about:blank"])).toBeUndefined();
  });

  it("names the WebRTC problem first, then the proxy one", () => {
    expect(attachedChromiumRefusal([CHROME, "--enable-automation", ...PROXY])).toBe(
      `${PREFIX}it was started without ${WEBRTC[0]} and without ${WEBRTC[1]}, so a page's WebRTC could send UDP to a host ` +
        "outside allowedOrigins (the full Chromium honours the first name, the headless shell the --force- one). Start the " +
        `browser with ${WEBRTC[0]} and ${WEBRTC[1]}.`
    );
    expect(attachedChromiumRefusal([CHROME, "--enable-automation", ...WEBRTC])).toBe(
      `${PREFIX}it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${BECAUSE}`
    );
  });

  it("does not read the program path as a switch", () => {
    expect(attachedChromiumRefusal([PROXY[0]!, PROXY[1]!, ...WEBRTC])).toMatch(/^allowedOrigins cannot be enforced on this Chromium attached over CDP: it was started without --proxy-server, /u);
  });

  it("refuses a command line it could not read when no host vouches for the browser, naming every switch", () => {
    expect(attachedChromiumRefusal(undefined)).toBe(ATTACHED_CHROMIUM_UNREADABLE_REFUSAL);
    expect(ATTACHED_CHROMIUM_UNREADABLE_REFUSAL).toBe(
      `${PREFIX}its command line could not be read (Browser.getBrowserCommandLine answers only for a browser started ` +
        "with --enable-automation), so the provider cannot check that WebRTC and WebTransport send no UDP outside a proxy. " +
        `Start it with --enable-automation, ${WEBRTC[0]}, ${WEBRTC[1]}, --proxy-server=<proxy>, --proxy-bypass-list=<-loopback>; ` +
        "a host that started the browser itself can vouch for its launch arguments instead (launchArgsAttestation)."
    );
  });

  it("accepts the launch arguments a host vouches for when the command line cannot be read", () => {
    expect(attachedChromiumRefusal(undefined, [...WEBRTC, ...PROXY])).toBeUndefined();
  });

  it("refuses attested arguments that lack a switch, saying the host vouched for them", () => {
    expect(attachedChromiumRefusal(undefined, [...WEBRTC])).toBe(
      `${PREFIX}its command line could not be read, and by the launch arguments its host vouches for (launchArgsAttestation) ` +
        `it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${BECAUSE}`
    );
  });

  it("lets a readable command line decide, whatever the host vouches for", () => {
    expect(attachedChromiumRefusal([CHROME, "--enable-automation", ...WEBRTC], [...WEBRTC, ...PROXY])).toBe(
      `${PREFIX}it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${BECAUSE}`
    );
    expect(attachedChromiumRefusal([CHROME, "--enable-automation", ...WEBRTC, ...PROXY], [])).toBeUndefined();
  });
});

describe("attestedLaunchArgs", () => {
  it("asks the host's function for the endpoint being attached, and takes an array of strings", () => {
    const asked: string[] = [];
    const args = attestedLaunchArgs((endpoint) => {
      asked.push(endpoint);
      return [...WEBRTC];
    }, "http://127.0.0.1:9222");
    expect(asked).toEqual(["http://127.0.0.1:9222"]);
    expect(args).toEqual(WEBRTC);
  });

  it("counts no function, a function that throws, and any answer but an array of strings as no answer", () => {
    expect(attestedLaunchArgs(undefined, "http://127.0.0.1:9222")).toBeUndefined();
    expect(attestedLaunchArgs(() => {
      throw new Error("not mine");
    }, "http://127.0.0.1:9222")).toBeUndefined();
    for (const answer of [undefined, null, "--enable-automation", [1, 2], { 0: "--proxy-server=x" }]) {
      expect(attestedLaunchArgs(() => answer, "http://127.0.0.1:9222")).toBeUndefined();
    }
  });
});

describe("LAUNCH_ARGS_ATTESTATION_TYPE_ERROR", () => {
  it("says only a function from the embedding host counts", () => {
    expect(LAUNCH_ARGS_ATTESTATION_TYPE_ERROR).toBe(
      "launchArgsAttestation must be a function the embedding host passes to the provider's constructor: (cdpEndpoint) => " +
        "the launch arguments of a browser it started itself, or undefined. A value read from JSON, a tool input or a " +
        "model's output cannot be one."
    );
  });
});
