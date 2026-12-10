// allowedOrigins and the UDP a page can send outside every request: WebRTC's STUN and TURN traffic, and a
// WebTransport session's QUIC. Each case opens a page that asks for a STUN binding from a host outside the allow list
// (this machine's own non-loopback address, and 127.0.0.1), for a TURN relay over TCP from the same host, and opens a
// WebTransport session to that host and to 127.0.0.1 on an unlisted port; local UDP listeners and a local TCP listener
// record every packet and connection, and the property is that they record none. The control opens the same page
// without allowedOrigins and the listeners record packets, so they can see one. Chromium (the full binary and the
// headless shell, each of which honours one name of the WebRTC policy switch) and Firefox the provider launches;
// WebKit, whose pages do send STUN over UDP and which therefore refuses allowedOrigins; a Chromium and a headless shell
// attached over CDP, which must have been started with the proxy-only WebRTC policy under both names and behind one
// proxy for every host (a local forwarding proxy that relays only to loopback), with each missing, with a command line
// that cannot be read, and with the launch arguments an embedder vouches for instead. Local listeners only; nothing
// leaves the machine.
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { networkInterfaces } from "node:os";

import { chromium, webkit, type Browser, type LaunchOptions } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { startForwardingProxy, type ForwardingProxy } from "../test/forwarding-proxy.js";
import { createOmegaPlaywrightBrowserToolsProvider, resolveChromiumExecutablePath, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

const WEBRTC_SWITCH = "--webrtc-ip-handling-policy=disable_non_proxied_udp";
const FORCE_WEBRTC_SWITCH = "--force-webrtc-ip-handling-policy=disable_non_proxied_udp";
const WEBRTC_SWITCHES = [WEBRTC_SWITCH, FORCE_WEBRTC_SWITCH];
// ICE normally ignores loopback interfaces. Permit them in this local-only fixture so the positive
// controls still send STUN/TURN inside an egressless namespace. Apply this to the boundary cases too:
// the provider's proxy-only policy must hold even when the browser can gather loopback candidates.
const LOOPBACK_ICE = "--allow-loopback-in-peer-connection";
const loopbackIceOptions = (engine: "chromium" | "firefox"): LaunchOptions => engine === "chromium"
  ? { args: [LOOPBACK_ICE] }
  : { firefoxUserPrefs: { "media.peerconnection.ice.loopback": true } };
/** Playwright's headless shell: what a headless launch runs when no full Chromium is installed, or by this channel. */
const HEADLESS_SHELL: LaunchOptions = { channel: "chromium-headless-shell", args: [LOOPBACK_ICE] };
const WEBKIT_REFUSAL =
  "allowedOrigins cannot be enforced on WebKit: its pages can create an RTCPeerConnection, whose UDP traffic no proxy " +
  "carries, and WebKit has no setting that limits WebRTC to proxied connections. Use Chromium or Firefox.";

let site: Server;
let siteOrigin = "";
let udp: UdpSocket;
let udpPort = 0;
let turn: NetServer;
let turnPort = 0;
let quic: UdpSocket;
let quicPort = 0;
let outsideHost = "";
/** The proxy an attached Chromium under allowedOrigins runs behind. */
let attachProxy: ForwardingProxy;
const udpPackets: string[] = [];
const turnConnections: string[] = [];
const quicPackets: string[] = [];
const reports = new Map<string, { readonly rtc: string; readonly webTransport: string; readonly candidates: readonly string[]; readonly error: string | null }>();

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** This machine's first non-loopback IPv4 address: a host outside the allow list that is still this machine. */
function outsideAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return "127.0.0.1";
}

function stunPage(label: string): string {
  const servers = [
    { urls: [`stun:${outsideHost}:${udpPort}`, `stun:127.0.0.1:${udpPort}`] },
    { urls: [`turn:${outsideHost}:${turnPort}?transport=tcp`], username: "probe", credential: ["turn", "fixture"].join("-") }
  ];
  return `<!doctype html><title>pending</title><script>(async () => {
    const out = { rtc: typeof RTCPeerConnection, webTransport: typeof WebTransport, candidates: [], error: null };
    const transports = [];
    for (const host of ["${outsideHost}", "127.0.0.1"]) {
      try {
        // A WebTransport session sends QUIC over UDP; its promises are left to fail.
        const transport = new WebTransport("https://" + host + ":${quicPort}/probe");
        transport.ready.catch(() => undefined);
        transport.closed.catch(() => undefined);
        transports.push(transport);
      } catch {}
    }
    try {
      const pc = new RTCPeerConnection({ iceServers: ${JSON.stringify(servers)} });
      pc.createDataChannel("probe");
      pc.onicecandidate = (event) => { if (event.candidate) out.candidates.push(event.candidate.candidate.split(" ").slice(4, 8).join(" ")); };
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((resolve) => setTimeout(resolve, 3000));
      pc.close();
    } catch (error) { out.error = String(error); }
    for (const transport of transports) { try { transport.close(); } catch {} }
    await fetch("/report?label=${label}", { method: "POST", body: JSON.stringify(out) }).catch(() => undefined);
    document.title = "stun-done";
  })();</script>`;
}

beforeAll(async () => {
  outsideHost = outsideAddress();
  udp = createSocket("udp4");
  udp.on("message", (_message, remote) => udpPackets.push(`${remote.address}:${remote.port}`));
  await new Promise<void>((resolve) => udp.bind(0, "0.0.0.0", () => resolve()));
  udpPort = udp.address().port;
  turn = createNetServer((socket) => {
    turnConnections.push(`${socket.remoteAddress}:${socket.remotePort}`);
    socket.destroy();
  });
  turnPort = await new Promise<number>((resolve) => turn.listen(0, "0.0.0.0", () => resolve((turn.address() as AddressInfo).port)));
  // The attached browser's own proxy (not CDP interception) governs TURN. Keep this endpoint
  // forbidden even when outsideAddress falls back to loopback; otherwise the fixture relays it.
  attachProxy = await startForwardingProxy({ blockedPorts: [turnPort] });
  quic = createSocket("udp4");
  quic.on("message", (_message, remote) => quicPackets.push(`${remote.address}:${remote.port}`));
  await new Promise<void>((resolve) => quic.bind(0, "0.0.0.0", () => resolve()));
  quicPort = quic.address().port;
  site = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://site");
    if (url.pathname === "/report") {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        reports.set(url.searchParams.get("label") ?? "", JSON.parse(body) as never);
        response.writeHead(204);
        response.end();
      });
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(url.pathname === "/stun" ? stunPage(url.searchParams.get("label") ?? "") : "<!doctype html><title>Landing</title>");
  });
  siteOrigin = `http://127.0.0.1:${await new Promise<number>((resolve) => site.listen(0, "127.0.0.1", () => resolve((site.address() as AddressInfo).port)))}`;
});

afterAll(async () => {
  await attachProxy.close();
  udp.close();
  quic.close();
  site.closeAllConnections();
  await Promise.all([site, turn].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

/** Opens the STUN page in `provider` and returns what reached the listeners and what the page reported. */
async function stun(
  provider: OmegaPlaywrightBrowserToolsProvider,
  label: string
): Promise<{ readonly udp: string[]; readonly tcp: string[]; readonly quic: string[]; readonly report: ReturnType<typeof reports.get> }> {
  const udpBefore = udpPackets.length;
  const tcpBefore = turnConnections.length;
  const quicBefore = quicPackets.length;
  // The tab exists before the open, so the page's refused requests are same-tab ones.
  await provider.listTabs();
  // A refused TURN tunnel is a refusal during the call and fails it; the property under test is what reached the listeners.
  await provider.open({ url: `${siteOrigin}/stun?label=${label}` }).catch((error: unknown) => {
    if ((error as { name?: string }).name !== "BrowserOriginPolicyError") throw error;
  });
  for (let waited = 0; waited < 15_000 && !reports.has(label); waited += 100) await settle(100);
  await settle(1_000);
  return { udp: udpPackets.slice(udpBefore), tcp: turnConnections.slice(tcpBefore), quic: quicPackets.slice(quicBefore), report: reports.get(label) };
}

describe.each(["chromium", "firefox"] as const)("a page's WebRTC under allowedOrigins (%s, launched)", (engine) => {
  const run = runsOnBrowserEngine(engine);

  it.runIf(run)("control: without allowedOrigins the STUN request and the WebTransport session reach the UDP listeners", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, launchOptions: loopbackIceOptions(engine) });
    try {
      const seen = await stun(provider, `${engine}-control`);
      expect(seen.report?.rtc).toBe("function");
      expect(seen.report?.webTransport).toBe("function");
      expect(seen.udp.length).toBeGreaterThan(0);
      expect(seen.quic.length).toBeGreaterThan(0);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it.runIf(run)("a STUN request or a WebTransport session to a host outside allowedOrigins sends no UDP packet, and a TURN relay over TCP is refused", async () => {
    const caller: LaunchOptions = engine === "chromium"
      ? { args: [LOOPBACK_ICE, "--webrtc-ip-handling-policy=default", "--force-webrtc-ip-handling-policy=default"] }
      : { firefoxUserPrefs: { "media.peerconnection.ice.loopback": true, "media.peerconnection.ice.proxy_only": false } };
    for (const launchOptions of [loopbackIceOptions(engine), caller]) {
      const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [siteOrigin], launchOptions });
      try {
        const label = `${engine}-boundary-${launchOptions === caller ? "caller-setting" : "default"}`;
        const seen = await stun(provider, label);
        expect(seen.report?.rtc).toBe("function");
        expect(seen.report?.error).toBeNull();
        expect(seen.udp).toEqual([]);
        expect(seen.tcp).toEqual([]);
        expect(seen.quic).toEqual([]);
      } finally {
        await provider.close();
      }
    }
  }, 90_000);
});

describe("a page's WebRTC under allowedOrigins (chromium headless shell, launched)", () => {
  const run = runsOnBrowserEngine("chromium");

  it.runIf(run)("control: without allowedOrigins the headless shell's STUN request and WebTransport session reach the UDP listeners", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, launchOptions: HEADLESS_SHELL });
    try {
      const seen = await stun(provider, "shell-control");
      expect(seen.report?.rtc).toBe("function");
      expect(seen.report?.webTransport).toBe("function");
      expect(seen.udp.length).toBeGreaterThan(0);
      expect(seen.quic.length).toBeGreaterThan(0);
    } finally {
      await provider.close();
    }
  }, 60_000);

  it.runIf(run)("the headless shell, which honours only the --force- name, sends no UDP packet to a host outside allowedOrigins", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], launchOptions: HEADLESS_SHELL });
    try {
      const seen = await stun(provider, "shell-boundary");
      expect(seen.report?.rtc).toBe("function");
      expect(seen.report?.error).toBeNull();
      expect(seen.udp).toEqual([]);
      expect(seen.tcp).toEqual([]);
      expect(seen.quic).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);
});

describe("a page's WebRTC under allowedOrigins (webkit)", () => {
  const run = runsOnBrowserEngine("webkit");

  it.runIf(run)("control: a WebKit page creates an RTCPeerConnection and its STUN request reaches the UDP listener", async () => {
    const browser = await webkit.launch({ headless: true });
    const udpBefore = udpPackets.length;
    try {
      const page = await browser.newPage();
      await page.goto(`${siteOrigin}/stun?label=webkit-control`);
      for (let waited = 0; waited < 15_000 && !reports.has("webkit-control"); waited += 100) await settle(100);
      await settle(1_000);
    } finally {
      await browser.close();
    }
    expect(reports.get("webkit-control")?.rtc).toBe("function");
    expect(udpPackets.length).toBeGreaterThan(udpBefore);
  }, 60_000);

  it.runIf(run)("a WebKit launch with allowedOrigins throws the reason before any browser or proxy starts", async () => {
    const launch = vi.spyOn(webkit, "launch");
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine: "webkit", headless: true, screenshot: false, allowedOrigins: [siteOrigin] });
    const udpBefore = udpPackets.length;
    try {
      await expect(provider.open({ url: `${siteOrigin}/stun?label=webkit-boundary` })).rejects.toThrow(WEBKIT_REFUSAL);
      provider.bindSessionAllowedOrigins("managed", [siteOrigin]);
      provider.bindSession("managed");
      await expect(provider.open({ url: `${siteOrigin}/stun?label=webkit-managed` })).rejects.toThrow(WEBKIT_REFUSAL);
    } finally {
      await provider.close();
    }
    expect(launch).not.toHaveBeenCalled();
    launch.mockRestore();
    expect(udpPackets.slice(udpBefore)).toEqual([]);
    expect(reports.has("webkit-boundary") || reports.has("webkit-managed")).toBe(false);
  }, 60_000);
});

async function launchCdpChromium(extra: LaunchOptions): Promise<{ readonly browser: Browser; readonly cdpEndpoint: string }> {
  const port = await new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const free = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(free));
    });
  });
  const executablePath = extra.channel === undefined ? resolveChromiumExecutablePath() : undefined;
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    ...extra,
    // Playwright 1.60 does not pass --enable-automation; a case that needs the command line readable passes it.
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", LOOPBACK_ICE, ...(extra.args ?? [])]
  });
  const cdpEndpoint = `http://127.0.0.1:${port}`;
  for (let waited = 0; waited < 10_000; waited += 100) {
    if (await fetch(`${cdpEndpoint}/json/version`).then((response) => response.ok, () => false)) return { browser, cdpEndpoint };
    await settle(100);
  }
  await browser.close();
  throw new Error(`The CDP endpoint ${cdpEndpoint} never answered.`);
}

const ATTACHED = "allowedOrigins cannot be enforced on this Chromium attached over CDP: ";
const PROXY_REFUSAL_TAIL =
  "so a page's WebTransport session could send QUIC over UDP to a host outside allowedOrigins (Chromium opens " +
  "WebTransport only over a direct connection, and --disable-quic does not stop it). Start the browser with " +
  "--proxy-server=<proxy> and --proxy-bypass-list=<-loopback>, and without --no-proxy-server, --proxy-pac-url or " +
  "--proxy-auto-detect.";
const UNREADABLE =
  `${ATTACHED}its command line could not be read (Browser.getBrowserCommandLine answers only for a browser started with ` +
  "--enable-automation), so the provider cannot check that WebRTC and WebTransport send no UDP outside a proxy. Start it " +
  `with --enable-automation, ${WEBRTC_SWITCH}, ${FORCE_WEBRTC_SWITCH}, --proxy-server=<proxy>, --proxy-bypass-list=<-loopback>; ` +
  "a host that started the browser itself can vouch for its launch arguments instead (launchArgsAttestation).";

/** Opens the STUN page and expects the refusal, then that the page sent nothing a listener can see. */
async function expectRefused(provider: OmegaPlaywrightBrowserToolsProvider, label: string, refusal: string): Promise<void> {
  const udpBefore = udpPackets.length;
  const quicBefore = quicPackets.length;
  const tcpBefore = turnConnections.length;
  await expect(provider.open({ url: `${siteOrigin}/stun?label=${label}` })).rejects.toThrow(refusal);
  await settle(4_000);
  expect(reports.has(label)).toBe(false);
  expect(udpPackets.slice(udpBefore)).toEqual([]);
  expect(quicPackets.slice(quicBefore)).toEqual([]);
  expect(turnConnections.slice(tcpBefore)).toEqual([]);
}

describe("a page's WebRTC and WebTransport under allowedOrigins (chromium, attached over CDP)", () => {
  const run = runsOnBrowserEngine("chromium");

  it.runIf(run)("control: without allowedOrigins an attached Chromium needs no switch, and its page's STUN request and WebTransport session reach the UDP listeners", async () => {
    const attached = await launchCdpChromium({});
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, cdpEndpoint: attached.cdpEndpoint });
    try {
      const seen = await stun(provider, "cdp-control");
      expect(seen.report?.webTransport).toBe("function");
      expect(seen.udp.length).toBeGreaterThan(0);
      expect(seen.quic.length).toBeGreaterThan(0);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a Chromium started with the WebRTC policy under both names and one proxy for every host holds the policy: no UDP packet, no WebTransport packet, and its TURN relay goes to that browser's proxy", async () => {
    const attached = await launchCdpChromium({ args: ["--enable-automation", ...WEBRTC_SWITCHES, ...attachProxy.args] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
    const proxied = attachProxy.requests.length;
    try {
      const seen = await stun(provider, "cdp-held");
      expect(seen.report?.rtc).toBe("function");
      expect(seen.report?.webTransport).toBe("function");
      expect(seen.udp).toEqual([]);
      expect(seen.quic).toEqual([]);
      expect(seen.tcp).toEqual([]);
      // Outside the CDP pause, and documented so: WebRTC's TCP connections go through that browser's own proxy, which
      // here relays only to loopback.
      expect(attachProxy.requests.slice(proxied)).toContain(`CONNECT ${outsideHost}:${turnPort}`);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a Chromium started without the WebRTC policy is refused with the reason, and its page sends nothing", async () => {
    const attached = await launchCdpChromium({ args: ["--enable-automation", ...attachProxy.args] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
    try {
      await expectRefused(
        provider,
        "cdp-plain",
        `${ATTACHED}it was started without ${WEBRTC_SWITCH} and without ${FORCE_WEBRTC_SWITCH}, so a page's WebRTC could send ` +
          "UDP to a host outside allowedOrigins (the full Chromium honours the first name, the headless shell the --force- " +
          `one). Start the browser with ${WEBRTC_SWITCH} and ${FORCE_WEBRTC_SWITCH}.`
      );
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a Chromium started without a proxy, or with one that loopback bypasses, is refused with the reason, and its page sends nothing", async () => {
    for (const [label, proxyArgs, problem] of [
      ["cdp-no-proxy", [], "without --proxy-server and without --proxy-bypass-list=<-loopback>"],
      ["cdp-loopback-bypass", [attachProxy.args[0]!], "without --proxy-bypass-list=<-loopback>"],
      ["cdp-no-proxy-server", [...attachProxy.args, "--no-proxy-server"], "with --no-proxy-server"]
    ] as const) {
      const attached = await launchCdpChromium({ args: ["--enable-automation", ...WEBRTC_SWITCHES, ...proxyArgs] });
      const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
      try {
        await expectRefused(provider, label, `${ATTACHED}it was started ${problem}, ${PROXY_REFUSAL_TAIL}`);
      } finally {
        await provider.close();
        await attached.browser.close();
      }
    }
  }, 90_000);

  it.runIf(run)("a Chromium whose command line cannot be read (no --enable-automation) is refused with the reason, whatever a tool input carries", async () => {
    const attached = await launchCdpChromium({ args: [...WEBRTC_SWITCHES, ...attachProxy.args] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
    try {
      await expectRefused(provider, "cdp-unreadable", UNREADABLE);
      // A tool's input is not the provider's options: an attestation in it is not read.
      const vouched = [...WEBRTC_SWITCHES, ...attachProxy.args];
      await expect(provider.open({ url: `${siteOrigin}/`, launchArgsAttestation: () => vouched } as never)).rejects.toThrow(UNREADABLE);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a Chromium its embedder vouches for needs no --enable-automation: the attested switches hold, and nothing leaves", async () => {
    const attached = await launchCdpChromium({ args: [...WEBRTC_SWITCHES, ...attachProxy.args] });
    const asked: string[] = [];
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      allowedOrigins: [siteOrigin],
      cdpEndpoint: attached.cdpEndpoint,
      launchArgsAttestation: (endpoint) => {
        asked.push(endpoint);
        return endpoint === attached.cdpEndpoint ? [...WEBRTC_SWITCHES, ...attachProxy.args] : undefined;
      }
    });
    try {
      const seen = await stun(provider, "cdp-attested");
      expect(asked).toEqual([attached.cdpEndpoint]);
      expect(seen.report?.rtc).toBe("function");
      expect(seen.udp).toEqual([]);
      expect(seen.quic).toEqual([]);
      expect(seen.tcp).toEqual([]);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("an attestation for another endpoint, or a throwing function, gets the unreadable refusal; attested arguments that lack a switch are refused, naming it", async () => {
    const attached = await launchCdpChromium({ args: [...WEBRTC_SWITCHES, ...attachProxy.args] });
    const elsewhere = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      allowedOrigins: [siteOrigin],
      cdpEndpoint: attached.cdpEndpoint,
      launchArgsAttestation: (endpoint) => (endpoint === "http://127.0.0.1:9" ? [...WEBRTC_SWITCHES, ...attachProxy.args] : undefined)
    });
    const lacking = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      allowedOrigins: [siteOrigin],
      cdpEndpoint: attached.cdpEndpoint,
      launchArgsAttestation: () => [...WEBRTC_SWITCHES]
    });
    try {
      await expectRefused(elsewhere, "cdp-attested-elsewhere", UNREADABLE);
      await expectRefused(
        lacking,
        "cdp-attested-lacking",
        `${ATTACHED}its command line could not be read, and by the launch arguments its host vouches for (launchArgsAttestation) ` +
          `it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${PROXY_REFUSAL_TAIL}`
      );
    } finally {
      await elsewhere.close();
      await lacking.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a browser whose readable command line contradicts the attestation is refused by its command line", async () => {
    const attached = await launchCdpChromium({ args: ["--enable-automation", ...WEBRTC_SWITCHES] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({
      headless: true,
      screenshot: false,
      allowedOrigins: [siteOrigin],
      cdpEndpoint: attached.cdpEndpoint,
      launchArgsAttestation: () => [...WEBRTC_SWITCHES, ...attachProxy.args]
    });
    try {
      await expectRefused(provider, "cdp-contradicted", `${ATTACHED}it was started without --proxy-server and without --proxy-bypass-list=<-loopback>, ${PROXY_REFUSAL_TAIL}`);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a headless shell started with the policy under both names and one proxy for every host holds it: no UDP packet, no WebTransport packet", async () => {
    const attached = await launchCdpChromium({ ...HEADLESS_SHELL, args: ["--enable-automation", ...WEBRTC_SWITCHES, ...attachProxy.args] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
    try {
      const seen = await stun(provider, "cdp-shell-held");
      expect(seen.report?.rtc).toBe("function");
      expect(seen.report?.webTransport).toBe("function");
      expect(seen.udp).toEqual([]);
      expect(seen.quic).toEqual([]);
      expect(seen.tcp).toEqual([]);
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);

  it.runIf(run)("a headless shell started with the unprefixed switch only, which it ignores, is refused with the reason, and its page sends nothing", async () => {
    const attached = await launchCdpChromium({ ...HEADLESS_SHELL, args: ["--enable-automation", WEBRTC_SWITCH, ...attachProxy.args] });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: [siteOrigin], cdpEndpoint: attached.cdpEndpoint });
    try {
      await expectRefused(
        provider,
        "cdp-shell-unprefixed",
        `${ATTACHED}it was started without ${FORCE_WEBRTC_SWITCH}, so a page's WebRTC could send UDP to a host outside ` +
          "allowedOrigins (the full Chromium honours the first name, the headless shell the --force- one). Start the browser " +
          `with ${WEBRTC_SWITCH} and ${FORCE_WEBRTC_SWITCH}.`
      );
    } finally {
      await provider.close();
      await attached.browser.close();
    }
  }, 60_000);
});
