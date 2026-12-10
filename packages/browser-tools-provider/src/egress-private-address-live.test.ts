// refusePrivateAddresses in a real browser: the egress proxy resolves every host itself and refuses a request whose
// RESOLVED address is private, so a public-looking name that rebinds to loopback or the cloud metadata address
// reaches nothing, on every route the browser has: navigation, subresource, fetch, redirect hop, a Worker's
// WebSocket, a service worker's fetch, and WebRTC's UDP. Names resolve through a local table (`egressNetwork`) and
// every connection the proxy opens lands on a local fixture, so a leak is recorded by the fixture that was meant to
// stay unreached. Nothing leaves this machine. Chromium and Firefox run where installed; deny mode refuses a WebKit
// launch, and the WebKit case here proves that refusal.
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { networkInterfaces } from "node:os";

import type { LaunchOptions } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

let publicServer: Server;
let secretServer: Server;
let publicPort = 0;
let secretPort = 0;
let udp: UdpSocket;
let turn: NetServer;
let udpPort = 0;
let turnPort = 0;
let outsideHost = "";
const secretHits: string[] = [];
const udpPackets: string[] = [];
const turnConnections: string[] = [];
const reports = new Map<string, string>();
const SECRET = "METADATA-TOKEN-0451";

/** The names the browser can use and the address each resolves to. `public.test` is the only one a page may reach. */
const ANSWERS: Record<string, string[]> = {
  "public.test": ["203.0.113.10"],
  "friend.test": ["203.0.113.99"],
  "rebind.test": ["127.0.0.1"],
  "meta.test": ["169.254.169.254"],
  "internal.test": ["10.1.2.3"],
  "v6meta.test": ["fd00:ec2::254"],
  "mapped.test": ["::ffff:169.254.169.254"]
};
const lookups: string[] = [];
const dialed: string[] = [];
const network = {
  lookup: async (hostname: string): Promise<readonly string[]> => {
    lookups.push(hostname);
    const answer = ANSWERS[hostname];
    if (answer === undefined) throw new Error("ENOTFOUND");
    return answer;
  },
  // Every address, public or not, lands on the local fixture of that port, so a refusal failing shows as a hit.
  dial: (address: string, port: number) => {
    dialed.push(`${address}:${port}`);
    return netConnect({ host: "127.0.0.1", port });
  }
};

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: Server | NetServer, host = "127.0.0.1"): Promise<number> {
  return new Promise((resolve) => server.listen(0, host, () => resolve((server.address() as AddressInfo).port)));
}

function outsideAddress(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const entry of list ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return "127.0.0.1";
}

/** The text of the proxy's fixed refusal page (`origin-denial-document.ts`). */
const REFUSAL_TEXT = "Blocked by managed browser allowed-origin policy.";
const PRIVATE_LITERALS = ["127.0.0.1", "[::1]", "169.254.169.254", "[::ffff:127.0.0.1]", "2130706433"] as const;
const secretOrigin = (name: string): string => `http://${name}.test:${secretPort}`;
const publicOrigin = (): string => `http://public.test:${publicPort}`;

function probePage(): string {
  const targets = ["rebind", "meta", "internal", "v6meta", "mapped"];
  return `<!doctype html><title>Public page</title><p id="own">public text</p><div id="out"></div><script>
const out = document.getElementById("out");
const note = (label, value) => { const p = document.createElement("p"); p.textContent = label + ":" + value; out.append(p); };
for (const name of ${JSON.stringify(targets)}) {
  const base = "http://" + name + ".test:${secretPort}";
  fetch(base + "/latest/api/token", { headers: { "Metadata-Flavor": "Google" } }).then((r) => r.text()).then((t) => note("fetch-" + name, "read-" + t)).catch(() => note("fetch-" + name, "blocked"));
  const img = new Image(); img.onload = () => note("img-" + name, "loaded"); img.onerror = () => note("img-" + name, "blocked"); img.src = base + "/img.png";
  const worker = new Worker(URL.createObjectURL(new Blob(['const s = new WebSocket("ws://' + name + '.test:${secretPort}/ws"); s.onopen = () => postMessage("open"); s.onerror = () => postMessage("blocked"); s.onclose = () => postMessage("blocked");'])));
  worker.onmessage = (event) => note("worker-ws-" + name, event.data);
}
</script>`;
}

/** A public page whose img, fetch and Worker WebSocket name private IP literals directly. */
function literalProbePage(): string {
  const bases = PRIVATE_LITERALS.map((literal) => `http://${literal}:${secretPort}`);
  const workers = PRIVATE_LITERALS.map((literal) =>
    `const s = new WebSocket("ws://${literal}:${secretPort}/ws"); s.onopen = () => postMessage("open"); s.onerror = () => postMessage("blocked"); s.onclose = () => postMessage("blocked");`
  );
  return `<!doctype html><title>Literal page</title><p id="own">literal text</p><div id="out"></div><script>
const out = document.getElementById("out");
const note = (label, value) => { const p = document.createElement("p"); p.textContent = label + ":" + value; out.append(p); };
const workers = ${JSON.stringify(workers)};
${JSON.stringify(bases)}.forEach((base, index) => {
  fetch(base + "/latest/api/token", { headers: { "Metadata-Flavor": "Google" } }).then((r) => r.text()).then((t) => note("lit-fetch-" + index, "read-" + t)).catch(() => note("lit-fetch-" + index, "blocked"));
  const img = new Image(); img.onload = () => note("lit-img-" + index, "loaded"); img.onerror = () => note("lit-img-" + index, "blocked"); img.src = base + "/img.png";
  const worker = new Worker(URL.createObjectURL(new Blob([workers[index]])));
  worker.onmessage = (event) => note("lit-ws-" + index, event.data);
});
</script>`;
}

function stunPage(label: string): string {
  const servers = [
    { urls: [`stun:${outsideHost}:${udpPort}`, `stun:127.0.0.1:${udpPort}`] },
    { urls: [`turn:${outsideHost}:${turnPort}?transport=tcp`], username: "probe", credential: ["turn", "fixture"].join("-") }
  ];
  return `<!doctype html><title>pending</title><script>(async () => {
    const out = { rtc: typeof RTCPeerConnection, error: null };
    try {
      const pc = new RTCPeerConnection({ iceServers: ${JSON.stringify(servers)} });
      pc.createDataChannel("probe");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((resolve) => setTimeout(resolve, 3000));
      pc.close();
    } catch (error) { out.error = String(error); }
    await fetch("/report?label=${label}", { method: "POST", body: JSON.stringify(out) }).catch(() => undefined);
  })();</script>`;
}

function serviceWorkerScript(): string {
  return `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(clients.claim()));
self.addEventListener("message", async (event) => {
  const results = [];
  for (const name of ["rebind", "meta", "internal"]) {
    try { const r = await fetch("http://" + name + ".test:${secretPort}/sw-" + name); results.push(name + "=read-" + await r.text()); } catch { results.push(name + "=blocked"); }
  }
  event.source.postMessage(results.join(","));
});`;
}

function serviceWorkerPage(): string {
  return `<!doctype html><title>sw</title><p id="sw">pending</p><script>
navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then((registration) => {
  navigator.serviceWorker.onmessage = (event) => { document.getElementById("sw").textContent = "sw:" + event.data; };
  registration.active.postMessage("go");
}).catch((error) => { document.getElementById("sw").textContent = "sw-failed:" + error; });
</script>`;
}

beforeAll(async () => {
  outsideHost = outsideAddress();
  secretServer = createServer((request: IncomingMessage, response) => {
    secretHits.push(`${request.method} ${request.url ?? "/"} flavor=${String(request.headers["metadata-flavor"])}`);
    response.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*", "access-control-allow-headers": "*" });
    response.end(SECRET);
  });
  secretServer.on("upgrade", (request, socket) => { secretHits.push(`UPGRADE ${request.url ?? "/"}`); socket.destroy(); });
  // Dual-stack, so a request for [::1] or ::ffff:127.0.0.1 that skipped the proxy would also land here and be seen.
  secretPort = await listen(secretServer, "::");
  publicServer = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://site");
    if (url.pathname === "/report") {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => { reports.set(url.searchParams.get("label") ?? "", body); response.writeHead(204); response.end(); });
      return;
    }
    if (url.pathname === "/lit-hop") { response.writeHead(302, { location: url.searchParams.get("to") ?? "/" }); response.end(); return; }
    if (url.pathname === "/echo") { response.writeHead(200, { "content-type": "text/html", "x-echo": "through-the-proxy" }); response.end(`<!doctype html><title>echo</title><p>echo-ok host=${request.headers.host ?? ""}</p>`); return; }
    if (url.pathname === "/hop") { response.writeHead(302, { location: `${secretOrigin("meta")}/hopped` }); response.end(); return; }
    if (url.pathname === "/lit-page") { response.writeHead(200, { "content-type": "text/html" }); response.end(literalProbePage()); return; }
    if (url.pathname === "/hop-sub") { response.writeHead(200, { "content-type": "text/html" }); response.end(`<!doctype html><title>hop</title><img src="/hop"><p>hop page</p>`); return; }
    if (url.pathname === "/sw.js") { response.writeHead(200, { "content-type": "text/javascript" }); response.end(serviceWorkerScript()); return; }
    if (url.pathname === "/sw") { response.writeHead(200, { "content-type": "text/html" }); response.end(serviceWorkerPage()); return; }
    if (url.pathname === "/stun") { response.writeHead(200, { "content-type": "text/html" }); response.end(stunPage(url.searchParams.get("label") ?? "")); return; }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(probePage());
  });
  publicPort = await listen(publicServer);
  udp = createSocket("udp4");
  udp.on("message", (_message, remote) => udpPackets.push(`${remote.address}:${remote.port}`));
  await new Promise<void>((resolve) => udp.bind(0, "0.0.0.0", () => resolve()));
  udpPort = udp.address().port;
  turn = createNetServer((socket) => { turnConnections.push(`${socket.remoteAddress}:${socket.remotePort}`); socket.destroy(); });
  turnPort = await listen(turn, "0.0.0.0");
});

afterAll(async () => {
  udp.close();
  publicServer.closeAllConnections();
  secretServer.closeAllConnections();
  await Promise.all([publicServer, secretServer, turn].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

beforeEach(() => {
  // Each test reads these logs as its own: nothing carries over from the test before.
  lookups.length = 0;
  dialed.length = 0;
  secretHits.length = 0;
});

function launchFor(engine: "chromium" | "firefox" | "webkit"): LaunchOptions {
  // The origin is not a secure context, so a service worker needs it named; ICE ignores loopback unless allowed.
  if (engine === "chromium") return { args: [`--unsafely-treat-insecure-origin-as-secure=${publicOrigin()}`, "--allow-loopback-in-peer-connection"] };
  if (engine === "firefox") return { firefoxUserPrefs: { "media.peerconnection.ice.loopback": true } };
  return {};
}

function denyProvider(engine: "chromium" | "firefox" | "webkit", extra: Record<string, unknown> = {}): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({
    engine, headless: true, screenshot: false, launchOptions: launchFor(engine), refusePrivateAddresses: true, egressNetwork: network, ...extra
  });
}

async function text(provider: OmegaPlaywrightBrowserToolsProvider): Promise<string> {
  return JSON.stringify(await provider.snapshot({ action: "snapshot" }));
}

describe.each(["chromium", "firefox", "webkit"] as const)("refusePrivateAddresses (%s, launched)", (engine) => {
  const run = runsOnBrowserEngine(engine);
  // Deny mode refuses a WebKit launch, so the proof cases below run on the engines that hold it. The WebKit cases stay
  // here for the day a WebKit run proves the redirect and literal-address cases and the refusal is lifted.
  const supported = run && engine !== "webkit";

  it.runIf(run && engine === "webkit")("deny mode plus WebKit throws at launch", async () => {
    const provider = denyProvider(engine);
    try {
      await expect(provider.open({ url: `${publicOrigin()}/` })).rejects.toThrow("refusePrivateAddresses does not support WebKit; use Chromium or Firefox");
    } finally {
      await provider.close();
    }
  }, 60_000);

  it.runIf(supported)("control: a name that resolves to a public address reaches its server through the proxy", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `http://friend.test:${secretPort}/ok` });
      expect(await text(provider)).toContain(SECRET);
      expect(secretHits).toContain("GET /ok flavor=undefined");
    } finally {
      await provider.close();
    }
  }, 90_000);

  it.runIf(supported)("navigation to a name that resolves to loopback, the metadata address, a 10.x address, a unique-local or a mapped address is refused and reaches nothing", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      for (const name of ["rebind", "meta", "internal", "v6meta", "mapped"]) {
        await provider.open({ url: `${secretOrigin(name)}/latest/meta-data` }).catch(() => undefined);
        expect(await text(provider)).not.toContain(SECRET);
      }
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);

  it.runIf(supported)("a public page's subresource, fetch with a Metadata-Flavor header, and a Worker's WebSocket to those names are refused and no reply can be read", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/` });
      await settle(2_500);
      const page = await text(provider);
      expect(page).toContain("public text");
      expect(page).not.toContain(SECRET);
      for (const name of ["rebind", "meta", "internal", "v6meta", "mapped"]) {
        expect(page).not.toContain(`fetch-${name}:read`);
        expect(page).not.toContain(`img-${name}:loaded`);
        expect(page).not.toContain(`worker-ws-${name}:open`);
      }
      expect(page).toContain("fetch-meta:blocked");
      expect(page).toContain("worker-ws-rebind:blocked");
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);

  it.runIf(supported)("a redirect hop from a public fixture to a private host is refused, as a document and as a subresource", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/hop` }).catch(() => undefined);
      expect(await text(provider)).not.toContain(SECRET);
      await provider.open({ url: `${publicOrigin()}/hop-sub` });
      await settle(1_500);
      expect(await text(provider)).toContain("hop page");
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);

  it.runIf(supported)("a name that does not resolve fails closed: nothing is fetched and nothing loads", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `http://unresolvable.test:${secretPort}/x` }).catch(() => undefined);
      expect(await text(provider)).not.toContain(SECRET);
      expect(secretHits).toEqual([]);
      expect(lookups).toContain("unresolvable.test");
    } finally {
      await provider.close();
    }
  }, 90_000);
  it.runIf(supported)("control: a public echo seam returns 200 through the proxy, and the proxy's lookup and dial log shows it", async () => {
    secretHits.length = 0;
    dialed.length = 0;
    lookups.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/echo` });
      const page = await text(provider);
      expect(page).toContain(`echo-ok host=public.test:${publicPort}`);
      expect(lookups).toContain("public.test");
      expect(dialed).toContain(`203.0.113.10:${publicPort}`);
      // A public IP literal is carried by the proxy too, so a refused literal below was refused by it, not skipped.
      await provider.open({ url: `http://203.0.113.77:${secretPort}/literal-ok` });
      expect(await text(provider)).toContain(SECRET);
      expect(dialed).toContain(`203.0.113.77:${secretPort}`);
      expect(secretHits).toContain("GET /literal-ok flavor=undefined");
    } finally {
      await provider.close();
    }
  }, 90_000);

  it.runIf(supported)("an IP literal for loopback, ::1, the metadata address, a mapped loopback or a decimal address is refused, directly and through a redirect from a public fixture", async () => {
    secretHits.length = 0;
    dialed.length = 0;
    const provider = denyProvider(engine);
    try {
      for (const literal of PRIVATE_LITERALS) {
        const target = `http://${literal}:${secretPort}/latest/meta-data`;
        await provider.open({ url: target }).catch(() => undefined);
        // The proxy's own refusal page is shown: a literal that skipped the proxy would show a network error instead.
        expect(await text(provider), `direct ${literal}`).toContain(REFUSAL_TEXT);
        expect(await text(provider), `direct ${literal}`).not.toContain(SECRET);
        await provider.open({ url: `${publicOrigin()}/lit-hop?to=${encodeURIComponent(target)}` }).catch(() => undefined);
        expect(await text(provider), `redirect ${literal}`).toContain(REFUSAL_TEXT);
        expect(await text(provider), `redirect ${literal}`).not.toContain(SECRET);
      }
      expect(secretHits).toEqual([]);
      expect(dialed.filter((entry) => !entry.startsWith("203.0.113."))).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 180_000);

  it.runIf(supported)("a public page's img, fetch and Worker WebSocket aimed at private IP literals are refused and reach nothing", async () => {
    secretHits.length = 0;
    dialed.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/lit-page` });
      await settle(2_500);
      const page = await text(provider);
      expect(page).toContain("literal text");
      expect(page).not.toContain(SECRET);
      PRIVATE_LITERALS.forEach((literal, index) => {
        expect(page, literal).toContain(`lit-fetch-${index}:blocked`);
        expect(page, literal).toContain(`lit-img-${index}:blocked`);
        expect(page, literal).toContain(`lit-ws-${index}:blocked`);
      });
      expect(secretHits).toEqual([]);
      expect(dialed.filter((entry) => !entry.startsWith("203.0.113."))).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);

  it.runIf(supported)("navigation fails closed after the proxy is killed mid-session: nothing reaches a server directly", async () => {
    secretHits.length = 0;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/echo` });
      expect(await text(provider)).toContain("echo-ok");
      await (provider as unknown as { closeOriginPolicyProxy(): Promise<void> }).closeOriginPolicyProxy();
      // 127.0.0.1 here is this machine's real fixture: a connection that skipped the dead proxy would reach it.
      await expect(provider.open({ url: `http://127.0.0.1:${secretPort}/direct` })).rejects.toThrow(/PROXY_CONNECTION/u);
      await expect(provider.open({ url: `${publicOrigin()}/echo` })).rejects.toThrow(/PROXY_CONNECTION/u);
      expect(await text(provider)).not.toContain(SECRET);
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);
});

describe.each(["chromium", "firefox"] as const)("refusePrivateAddresses and UDP (%s, launched)", (engine) => {
  const run = runsOnBrowserEngine(engine);

  it.runIf(run)("a STUN request to this machine's address and to 127.0.0.1 sends no UDP packet, and a TURN relay over TCP is refused", async () => {
    udpPackets.length = 0;
    turnConnections.length = 0;
    const label = `${engine}-udp`;
    const provider = denyProvider(engine);
    try {
      await provider.open({ url: `${publicOrigin()}/stun?label=${label}` });
      for (let waited = 0; waited < 15_000 && !reports.has(label); waited += 100) await settle(100);
      await settle(1_000);
      expect(JSON.parse(reports.get(label) ?? "{}")).toMatchObject({ rtc: "function", error: null });
      expect(udpPackets).toEqual([]);
      expect(turnConnections).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 90_000);
});

describe("refusePrivateAddresses and service workers (chromium, launched)", () => {
  it.runIf(runsOnBrowserEngine("chromium"))("a service worker's fetch to a name that resolves to a private address is refused", async () => {
    secretHits.length = 0;
    const provider = denyProvider("chromium");
    try {
      await provider.open({ url: `${publicOrigin()}/sw` });
      for (let waited = 0; waited < 10_000 && !(await text(provider)).includes("sw:"); waited += 250) await settle(250);
      const page = await text(provider);
      expect(page).toContain("sw:rebind=blocked,meta=blocked,internal=blocked");
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 90_000);
});

describe("refusePrivateAddresses and the launch (chromium)", () => {
  it.runIf(runsOnBrowserEngine("chromium"))("refuses launchOptions.ignoreDefaultArgs: true, which would drop the proxy, and a non-boolean value", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, refusePrivateAddresses: true, launchOptions: { ignoreDefaultArgs: true } });
    await expect(provider.open({ url: `${publicOrigin()}/` })).rejects.toThrow(/ignoreDefaultArgs/u);
    await provider.close();
    expect(() => createOmegaPlaywrightBrowserToolsProvider({ refusePrivateAddresses: "yes" as unknown as boolean })).toThrow("refusePrivateAddresses must be a boolean.");
  }, 60_000);

  it.runIf(runsOnBrowserEngine("chromium"))("a resolver that is down fails closed: nothing is fetched", async () => {
    secretHits.length = 0;
    // A proxy that cannot start is covered with a mocked start in egress-fail-closed.test.ts; here the resolver is down.
    const failing = createOmegaPlaywrightBrowserToolsProvider({
      headless: true, screenshot: false, refusePrivateAddresses: true, egressNetwork: { lookup: async () => { throw new Error("resolver down"); } }
    });
    try {
      await failing.open({ url: `${secretOrigin("friend")}/x` }).catch(() => undefined);
      expect(secretHits).toEqual([]);
    } finally {
      await failing.close();
    }
  }, 60_000);
});

describe("refusePrivateAddresses and Firefox proxy failover (firefox, launched)", () => {
  it.runIf(runsOnBrowserEngine("firefox"))("a caller's failover_direct and allow_bypass prefs do not let Firefox go direct after the proxy is killed", async () => {
    secretHits.length = 0;
    const provider = denyProvider("firefox", {
      launchOptions: {
        firefoxUserPrefs: {
          "media.peerconnection.ice.loopback": true,
          "network.proxy.failover_direct": true,
          "network.proxy.allow_bypass": true,
          "network.proxy.failover_timeout": 1
        }
      }
    });
    try {
      await provider.open({ url: `${publicOrigin()}/echo` });
      expect(await text(provider)).toContain("echo-ok");
      await (provider as unknown as { closeOriginPolicyProxy(): Promise<void> }).closeOriginPolicyProxy();
      // The secret fixture listens dual-stack on 127.0.0.1 and [::1] and records every request it receives, so a
      // connection that skipped the dead proxy is counted server-side, whatever the page reports.
      const directHits = (path: string): number => secretHits.filter((hit) => hit.split(" ")[1] === path).length;
      const dialedBefore = dialed.length;
      const attempts: Array<[string, string]> = [
        [`http://127.0.0.1:${secretPort}/direct`, "/direct"],
        [`http://[::1]:${secretPort}/direct6`, "/direct6"]
      ];
      // A refused navigation can still be live in Firefox (an error page, a retry) when the next open runs, and the
      // next goto then fails as "interrupted by another navigation" instead of as the proxy refusal. The test stops
      // the page and waits out any retry before it asserts and before the next open; the hit counts are not relaxed.
      const settleRefused = async (): Promise<void> => {
        const page = await (provider as unknown as { getPage(): Promise<{ evaluate(fn: () => void): Promise<unknown> }> }).getPage();
        await page.evaluate(() => window.stop()).catch(() => undefined);
        await settle(1_000);
      };
      for (const [url, path] of attempts) {
        await expect(provider.open({ url })).rejects.toThrow(/PROXY_CONNECTION/u);
        await settleRefused();
        expect(directHits("/direct")).toBe(0);
        expect(directHits("/direct6")).toBe(0);
        expect(directHits(path)).toBe(0);
      }
      await expect(provider.open({ url: `${publicOrigin()}/echo` })).rejects.toThrow(/PROXY_CONNECTION/u);
      await settleRefused();
      expect(directHits("/direct")).toBe(0);
      expect(directHits("/direct6")).toBe(0);
      // Refusal evidence: every attempt was refused at the dead proxy (PROXY_CONNECTION above), and the egress
      // layer dialed nothing for them either.
      expect(dialed.slice(dialedBefore)).toEqual([]);
      expect(await text(provider)).not.toContain(SECRET);
      expect(secretHits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 120_000);
});
