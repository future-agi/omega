// Provider options, each against a real Chromium and the fixture site on loopback: the snapshot caps,
// screenshots, the context and launch options, the origin boundary, attaching over CDP, the
// take-over options, and the permission guard.
import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";
import { startCdpBrowser } from "../../cdp-browser.ts";
import { startFixtureSite } from "../../fixture-site.ts";
import { main as allowedOrigins } from "./allowed-origins.ts";
import { main as attach } from "./attach.ts";
import { main as containerResolver } from "./container-resolver.ts";
import { main as contextAndId } from "./context-and-id.ts";
import { main as frameWatchdog } from "./frame-watchdog.ts";
import { main as newTabs } from "./new-tabs.ts";
import { main as permissions } from "./permissions.ts";
import { main as perCall } from "./per-call.ts";
import { main as persistentSession } from "./persistent-session.ts";
import { EXAMPLES, main as run } from "./run.ts";
import { main as screenshots } from "./screenshots.ts";
import { main as snapshotLimits } from "./snapshot-limits.ts";
import { main as storageState } from "./storage-state.ts";
import { main as vncEndpoint } from "./vnc-endpoint.ts";

async function lines(name: string, t: { mock: { method: (o: object, m: string, f: () => void) => { mock: { calls: { arguments: unknown[] }[] } } } }) {
  const log = t.mock.method(console, "log", () => {});
  await run(name);
  return log.mock.calls.map((call) => String(call.arguments[0]));
}

test("snapshot caps cut text, HTML, controls, tables and the screenshot, and say so", async (t) => {
  assert.deepEqual(await lines("snapshot-limits", t), [
    'text: 500 characters, then "[omega truncated 2147 chars]"',
    'html: 500 characters, then "[omega truncated 2744 chars]"',
    "accessibility snapshot cut: true",
    "controls: 2 of 6 kept",
    "tables: 1 of 2 listed, truncated: true",
    'cell: "Left the Rott...", 16 characters, cut: true',
    "table: 5 of 30 rows, 1 of 2 columns",
    "screenshot sent: false (capture_too_large)"
  ]);
});

test("per-call arguments: waitUntil and timeoutMs bound one load, includeScreenshot and a snapshot's caps override the provider's for one result", async (t) => {
  assert.deepEqual(await lines("per-call", t), [
    "waitUntil omitted: returned before the image arrived",
    'waitUntil "load": returned after the image arrived',
    'waitUntil "load", timeoutMs 500: page.goto: Timeout 500ms exceeded.',
    "screenshot: false, then includeScreenshot true: false, then true",
    "text kept: 500 by the provider's cap, 2000 with maxTextChars 2000"
  ]);
});

test("screenshotFullPage adds the whole page as context, or sends only the viewport", async (t) => {
  assert.deepEqual(await lines("screenshots", t), [
    "screenshotFullPage true: viewport 800x600, context 800 px wide, taller than the viewport",
    "screenshotFullPage false: viewport 800x600, no context image"
  ]);
});

test("contextOptions and launchOptions reach the page, and id names the provider in results", async (t) => {
  assert.deepEqual(await lines("context-and-id", t), [
    "provider: orders-browser, engine: chromium",
    "page says: viewport 800x600, language en-GB, gc: function"
  ]);
});

test("allowedOrigins refuses every other origin, even the same server under another name", async (t) => {
  assert.deepEqual(await lines("allowed-origins", t), [
    "open http://127.0.0.1:<port>/: Order status",
    "open https://example.com/: refused, browser_origin_not_allowed",
    "open http://localhost:<port>/: refused, browser_origin_not_allowed",
    "canonical: https://example.com",
    "https://example.com/pricing: Browser allowed origins must be exact credential-free HTTP(S) origins."
  ]);
});

test("cdpEndpoint attaches to a running Chromium, and close() leaves it running", async (t) => {
  assert.deepEqual(await lines("attach", t), [
    "attached and opened: Order status",
    "browser still running after close(): true"
  ]);
});

test("persistentCdpSession reports its tabs, and a second client restores them", async (t) => {
  assert.deepEqual(await lines("persistent-session", t), [
    "saved by the first client: 2 tab ids, active tab saved",
    "second client: 2 tabs, active /orders",
    "bind workspace-2: Persistent browser belongs to a different workspace session.",
    "without cdpEndpoint: A persistent workspace browser requires one fixed Chromium CDP endpoint and identity."
  ]);
});

test("persistentCdpSession activates the saved tab, whichever it is, and needs bindSession first", async () => {
  const site = await startFixtureSite();
  const chromium = await startCdpBrowser();
  const quiet = console.log;
  console.log = () => {};
  try {
    const { saved } = await persistentSession(chromium.endpoint, site.url);
    const order = saved.tabOrder ?? [];
    assert.equal(order.length, 2);
    for (const [activeTabId, path] of [[order[0]!, "/"], [order[1]!, "/orders"]] as const) {
      const client = createOmegaPlaywrightBrowserToolsProvider({
        cdpEndpoint: chromium.endpoint,
        persistentCdpSession: { sessionId: "workspace-1", activeTabId, tabOrder: order },
        screenshot: false
      });
      await assert.rejects(client.listTabs(), /Persistent browser session is not bound/);
      client.bindSession("workspace-1");
      await client.listTabs();
      assert.equal(new URL(client.currentUrl()).pathname, path);
      await client.close();
    }
  } finally {
    console.log = quiet;
    await chromium.stop();
    await site.close();
  }
});

test("vncEndpoint is what canVnc and vncEndpoint report, with the default DevTools port", async (t) => {
  assert.deepEqual(await lines("vnc-endpoint", t), [
    "without vncEndpoint: canVnc false, vncEndpoint undefined",
    'with vncEndpoint: canVnc true, vncEndpoint {"host":"127.0.0.1","novncPort":6080,"cdpPort":9222}'
  ]);
});

test("containerResolver attaches a session to its container and launches in process for the rest", async (t) => {
  assert.deepEqual(await lines("container-resolver", t), [
    "alice: Order status; canVnc false before the first page, true after; noVNC port 6080",
    "bob: All orders; canVnc false before the first page, false after; noVNC port none",
    "pages open in alice's container: http://127.0.0.1:<port>/"
  ]);
});

test("resolveInjectedStorageState seeds each bound session with its own cookies", async (t) => {
  assert.deepEqual(await lines("storage-state", t), [
    "no session bound: Signed out",
    "alice: Signed in as alice",
    "bob: Signed out",
    "alice: Signed in as alice"
  ]);
});

test("takeoverFrameTimeoutMs ends a take-over over a dead page, and 0 turns the watchdog off", async (t) => {
  assert.deepEqual(await lines("frame-watchdog", t), [
    "takeoverFrameTimeoutMs 300: take-over ended: true",
    "takeoverFrameTimeoutMs 0: take-over ended: false"
  ]);
});

test("autoActivateNewTabs moves the provider to a new tab only when it is true", async (t) => {
  assert.deepEqual(await lines("new-tabs", t), [
    "autoActivateNewTabs false: 2 tabs, on /track",
    "autoActivateNewTabs true: 2 tabs, on /orders"
  ]);
});

test("the new-tabs example waits for delayed popup creation and navigation", async (t) => {
  t.mock.method(console, "log", () => {});
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/track"
      ? '<a href="/orders" onclick="event.preventDefault(); setTimeout(() => window.open(\'/orders\'), 1000)">All orders in a new tab</a>'
      : "<h1>All orders</h1>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as { port: number };
    assert.deepEqual(await newTabs(`http://127.0.0.1:${port}/`), [
      "autoActivateNewTabs false: 2 tabs, on /track",
      "autoActivateNewTabs true: 2 tabs, on /orders"
    ]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("a permission controller refuses and queues a call the approval handler approved", async (t) => {
  assert.deepEqual(await lines("permissions", t), [
    "browser_open: refused",
    "pending requests: browser_open (Browser use needs a grant.)"
  ]);
});

test("run.ts knows every example and refuses an unknown name", async () => {
  // The examples run.ts calls as they are; the others it wraps with a Chromium or a model replay.
  assert.equal(EXAMPLES["snapshot-limits"], snapshotLimits);
  assert.equal(EXAMPLES.screenshots, screenshots);
  assert.equal(EXAMPLES["context-and-id"], contextAndId);
  assert.equal(EXAMPLES["allowed-origins"], allowedOrigins);
  assert.equal(EXAMPLES["storage-state"], storageState);
  assert.equal(EXAMPLES["new-tabs"], newTabs);
  assert.equal(EXAMPLES["per-call"], perCall);
  for (const wrapped of [attach, containerResolver, frameWatchdog, permissions, vncEndpoint]) {
    assert.equal(typeof wrapped, "function");
  }
  assert.deepEqual(Object.keys(EXAMPLES).sort(), [
    "allowed-origins",
    "attach",
    "container-resolver",
    "context-and-id",
    "frame-watchdog",
    "new-tabs",
    "per-call",
    "permissions",
    "persistent-session",
    "screenshots",
    "snapshot-limits",
    "storage-state",
    "vnc-endpoint"
  ]);
  await assert.rejects(run("unknown"), /Unknown example unknown/);
});
