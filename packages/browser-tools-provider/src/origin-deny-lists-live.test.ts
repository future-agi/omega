// deniedOrigins and blockIpLiterals in a real Chromium: every request type a page can make (document, image, fetch,
// frame, a Worker's WebSocket, a redirect hop) to a denied origin or an IP-literal host is refused and reaches
// nothing. Names resolve through a local table (`egressNetwork`) and every connection the egress proxy opens lands on
// one local fixture, which records the Host of each request it receives, so a leak shows as a recorded hit.
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, isIP, type AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

let fixture: Server;
let port = 0;
const hits: string[] = [];
const lookups: string[] = [];
const PUBLIC = ["203.0.113.10"];
const NAMES = ["ok.test", "bad.test", "sub.wild.test", "deep.sub.wild.test", "both.test", "other.test"];
const network = {
  lookup: async (hostname: string): Promise<readonly string[]> => {
    lookups.push(hostname);
    const literal = hostname.replace(/^\[|\]$/gu, "");
    if (isIP(literal) !== 0) return [literal];
    if (NAMES.includes(hostname)) return PUBLIC;
    throw new Error("ENOTFOUND");
  },
  dial: (_address: string, onPort: number) => netConnect({ host: "127.0.0.1", port: onPort })
};

const origin = (host: string): string => `http://${host}:${port}`;
const hostsHit = (): string[] => hits.map((hit) => hit.split(" ")[1] ?? "");
const hitFor = (host: string): boolean => hostsHit().includes(`${host}:${port}`);

/** A page on an allowed origin that reaches every base given in `?bases=` by image, fetch and Worker WebSocket. */
function probePage(): string {
  return `<!doctype html><title>Probe page</title><p id="own">probe text</p><div id="out"></div><script>
const out = document.getElementById("out");
const note = (label, value) => { const p = document.createElement("p"); p.textContent = label + ":" + value; out.append(p); };
const bases = JSON.parse(new URLSearchParams(location.search).get("bases") || "[]");
bases.forEach((base, index) => {
  const tag = String(index);
  fetch(base + "/data", { mode: "no-cors" }).then(() => note("fetch" + tag, "reached")).catch(() => note("fetch" + tag, "blocked"));
  const img = new Image(); img.onload = () => note("img" + tag, "reached"); img.onerror = () => note("img" + tag, "blocked"); img.src = base + "/img.png";
  const worker = new Worker(URL.createObjectURL(new Blob(['const s = new WebSocket("' + base.replace("http", "ws") + '/ws"); s.onopen = () => postMessage("reached"); s.onerror = () => postMessage("blocked"); s.onclose = () => postMessage("blocked");'])));
  worker.onmessage = (event) => note("ws" + tag, event.data);
});
</script>`;
}

beforeAll(async () => {
  fixture = createServer((request: IncomingMessage, response) => {
    hits.push(`${request.method} ${request.headers.host ?? ""} ${request.url ?? "/"}`);
    const url = new URL(request.url ?? "/", "http://fixture");
    if (url.pathname === "/hop") {
      response.writeHead(302, { location: url.searchParams.get("to") ?? "/" });
      response.end();
      return;
    }
    if (url.pathname === "/probe") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(probePage());
      return;
    }
    if (url.pathname === "/frame-page") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>Frame page</title><p>frame page</p><iframe src="${url.searchParams.get("src") ?? "/"}"></iframe>`);
      return;
    }
    if (url.pathname === "/hop-sub") {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html><title>Hop page</title><img src="/hop?to=${encodeURIComponent(url.searchParams.get("to") ?? "/")}"><p>hop page</p>`);
      return;
    }
    response.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
    response.end("<!doctype html><title>Landed</title><p>LANDED-TEXT</p>");
  });
  fixture.on("upgrade", (request, socket) => { hits.push(`UPGRADE ${request.headers.host ?? ""} ${request.url ?? "/"}`); socket.destroy(); });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  port = (fixture.address() as AddressInfo).port;
});

afterAll(async () => {
  fixture.closeAllConnections();
  await new Promise<void>((resolve) => fixture.close(() => resolve()));
});

function provider(options: Record<string, unknown>): OmegaPlaywrightBrowserToolsProvider {
  return createOmegaPlaywrightBrowserToolsProvider({
    headless: true, screenshot: false, refusePrivateAddresses: true, egressNetwork: network, ...options
  });
}

/**
 * The page as the host reads it (a read marked as the host's: an unmarked read is the agent's, and raises what the agent has not been told);
 * a refused frame may surface as the allowed-origin refusal, which is returned as text.
 */
async function pageText(p: OmegaPlaywrightBrowserToolsProvider): Promise<string> {
  try {
    return JSON.stringify(await p.hostNavigation(() => p.snapshot({ action: "snapshot" })));
  } catch (error) {
    if ((error as { name?: string }).name === "BrowserOriginPolicyError") return `REFUSED ${(error as Error).message}`;
    throw error;
  }
}

async function probe(p: OmegaPlaywrightBrowserToolsProvider, bases: string[]): Promise<string> {
  // A refused request raises the allowed-origin refusal from the call that was running; the page stays loaded.
  // The tab exists before the call that loads the page, so the page is the call's own tab and its refused subresources are same-tab ones.
  await p.listTabs();
  await p.open({ url: `${origin("ok.test")}/probe?bases=${encodeURIComponent(JSON.stringify(bases))}` }).catch((error: unknown) => {
    if ((error as { name?: string }).name !== "BrowserOriginPolicyError") throw error;
  });
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  return pageText(p);
}

const chromium = runsOnBrowserEngine("chromium");

describe("deniedOrigins (chromium, launched)", () => {
  it.runIf(chromium)("a denied origin's image, fetch, frame and WebSocket are refused; a named host that is not denied is carried", async () => {
    hits.length = 0;
    const p = provider({ deniedOrigins: [origin("bad.test")] });
    try {
      const page = await probe(p, [origin("bad.test"), origin("other.test")]);
      expect(page).toContain("probe text");
      expect(page).toContain("fetch0:blocked");
      expect(page).toContain("img0:blocked");
      expect(page).toContain("ws0:blocked");
      expect(page).toContain("fetch1:reached");
      expect(hits.some((hit) => hit.includes(`other.test:${port} /img.png`))).toBe(true);
      expect(hitFor("bad.test")).toBe(false);
      expect(hitFor("other.test")).toBe(true);
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("a denied origin's page is refused as a document, with the allowed-origin refusal shape, and reaches nothing", async () => {
    hits.length = 0;
    const p = provider({ deniedOrigins: [origin("bad.test")] });
    try {
      await expect(p.open({ url: `${origin("bad.test")}/landed` })).rejects.toMatchObject({
        name: "BrowserOriginPolicyError",
        denial: { code: "browser_origin_not_allowed", targetOrigin: origin("bad.test") }
      });
      expect(hitFor("bad.test")).toBe(false);
      const ok = await p.open({ url: `${origin("other.test")}/landed` });
      expect(ok.title).toBe("Landed");
    } finally {
      await p.close();
    }
  }, 90_000);

  it.runIf(chromium)("a redirect hop to a denied origin is refused, as a document and as a subresource", async () => {
    hits.length = 0;
    const p = provider({ deniedOrigins: [origin("bad.test")] });
    try {
      const target = encodeURIComponent(`${origin("bad.test")}/landed`);
      await p.open({ url: `${origin("ok.test")}/hop?to=${target}` }).catch(() => undefined);
      expect(await pageText(p)).not.toContain("LANDED-TEXT");
      await p.open({ url: `${origin("ok.test")}/hop-sub?to=${target}` });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await pageText(p)).toContain("hop page");
      expect(hitFor("bad.test")).toBe(false);
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("a frame of a denied origin is refused and reaches nothing; a frame of another origin loads", async () => {
    hits.length = 0;
    const p = provider({ deniedOrigins: [origin("bad.test")] });
    try {
      await p.open({ url: `${origin("ok.test")}/frame-page?src=${encodeURIComponent(`${origin("bad.test")}/landed`)}` }).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(await pageText(p)).not.toContain("LANDED-TEXT");
      expect(hitFor("bad.test")).toBe(false);
      await p.open({ url: `${origin("ok.test")}/frame-page?src=${encodeURIComponent(`${origin("other.test")}/landed`)}` });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(hitFor("other.test")).toBe(true);
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("a *.wild.test pattern refuses a subdomain at any depth and still carries another host", async () => {
    hits.length = 0;
    const p = provider({ deniedOrigins: ["*.wild.test"] });
    try {
      const page = await probe(p, [origin("sub.wild.test"), origin("deep.sub.wild.test"), origin("other.test")]);
      expect(page).toContain("fetch0:blocked");
      expect(page).toContain("fetch1:blocked");
      expect(page).toContain("ws1:blocked");
      expect(page).toContain("fetch2:reached");
      expect(hitFor("sub.wild.test")).toBe(false);
      expect(hitFor("deep.sub.wild.test")).toBe(false);
      await expect(p.open({ url: `${origin("sub.wild.test")}/landed` })).rejects.toMatchObject({ name: "BrowserOriginPolicyError" });
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("a denied origin wins over an allowed one: allowedOrigins lists it and it is still refused", async () => {
    hits.length = 0;
    const p = provider({ allowedOrigins: [origin("ok.test"), origin("both.test"), origin("other.test")], deniedOrigins: [origin("both.test")] });
    try {
      const page = await probe(p, [origin("both.test"), origin("other.test"), origin("bad.test")]);
      expect(page).toContain("fetch0:blocked");
      expect(page).toContain("img0:blocked");
      expect(page).toContain("ws0:blocked");
      expect(page).toContain("fetch1:reached");
      // Not on the allow list: still refused by it.
      expect(page).toContain("fetch2:blocked");
      expect(hitFor("both.test")).toBe(false);
      expect(hitFor("bad.test")).toBe(false);
      await expect(p.open({ url: `${origin("both.test")}/landed` })).rejects.toMatchObject({ name: "BrowserOriginPolicyError" });
    } finally {
      await p.close();
    }
  }, 120_000);
});

describe("blockIpLiterals (chromium, launched)", () => {
  const literals = ["203.0.113.5", "[2001:db8::1]", "3405803781", "0xCB007105"];

  it.runIf(chromium)("control: without blockIpLiterals the same IP-literal hosts reach the fixture", async () => {
    hits.length = 0;
    const p = provider({});
    try {
      await probe(p, [origin("203.0.113.5"), origin("[2001:db8::1]")]);
      expect(hitFor("203.0.113.5")).toBe(true);
      expect(hitFor("[2001:db8::1]")).toBe(true);
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("refuses an IPv4, an IPv6, a decimal and a hex literal for image, fetch, frame and WebSocket, and carries a named host", async () => {
    hits.length = 0;
    lookups.length = 0;
    const p = provider({ blockIpLiterals: true });
    try {
      const page = await probe(p, [...literals.map(origin), origin("other.test")]);
      literals.forEach((_literal, index) => {
        expect(page, `literal ${index}`).toContain(`fetch${index}:blocked`);
        expect(page, `literal ${index}`).toContain(`img${index}:blocked`);
        expect(page, `literal ${index}`).toContain(`ws${index}:blocked`);
      });
      expect(page).toContain(`fetch${literals.length}:reached`);
      expect(hostsHit().filter((host) => /^[\d[]/u.test(host))).toEqual([]);
      expect(lookups.filter((name) => isIP(name.replace(/^\[|\]$/gu, "")) !== 0)).toEqual([]);
      expect(hitFor("other.test")).toBe(true);
    } finally {
      await p.close();
    }
  }, 120_000);

  it.runIf(chromium)("refuses an IP-literal document directly and through a redirect hop", async () => {
    hits.length = 0;
    const p = provider({ blockIpLiterals: true });
    try {
      for (const literal of literals) {
        await expect(p.open({ url: `${origin(literal)}/landed` }), literal).rejects.toMatchObject({
          name: "BrowserOriginPolicyError",
          denial: { code: "browser_origin_not_allowed" }
        });
        const target = encodeURIComponent(`${origin(literal)}/landed`);
        await p.open({ url: `${origin("ok.test")}/hop?to=${target}` }).catch(() => undefined);
        expect(await pageText(p), literal).not.toContain("LANDED-TEXT");
        await p.open({ url: `${origin("ok.test")}/hop-sub?to=${target}` });
        await new Promise((resolve) => setTimeout(resolve, 800));
        expect(await pageText(p), literal).toContain("hop page");
      }
      expect(hostsHit().filter((host) => /^[\d[]/u.test(host))).toEqual([]);
      const named = await p.open({ url: `${origin("other.test")}/landed` });
      expect(named.title).toBe("Landed");
    } finally {
      await p.close();
    }
  }, 180_000);

  it.runIf(chromium)("works without refusePrivateAddresses: a loopback IP literal is refused and the fixture sees nothing", async () => {
    hits.length = 0;
    const p = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, blockIpLiterals: true });
    try {
      await expect(p.open({ url: `http://127.0.0.1:${port}/landed` })).rejects.toMatchObject({ name: "BrowserOriginPolicyError" });
      expect(hits).toEqual([]);
    } finally {
      await p.close();
    }
  }, 60_000);
});
