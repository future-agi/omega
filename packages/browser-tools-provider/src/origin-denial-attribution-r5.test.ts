// Round 5: the items of the round-4 re-lens and fi-security's ruling on its three narrowings (items 1-8 of the task). Stand-in pages, no browser, except where a
// test says otherwise; refusals that only the egress tunnel makes come through the real proxy, over a real socket, so the owner of their connection is the one the
// recorder gives it.
//
// "RED" tests fail on the round-4 code (BASE) and pass with the fix. A "guard" passes at BASE and fails when the code of its item is reverted, or only pins a ruled limit.
import { connect as netConnect } from "node:net";
import { chromium } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAgentProcessRef, createInMemoryBrowserArtifactSink } from "@omega/core";
import { createDrivingBrowserSessionProvider } from "./driving-session-provider.js";
import { createPlaywrightBrowserSessionProvider, type BrowserPageSource } from "./session-provider.js";
import { hostCalls, modelToolCalls, runtimeCalls } from "./denial-callers.js";
import { ORIGIN_DENIAL_CSP } from "./origin-denial-document.js";
import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

const ALLOWED = "http://ok.test";
const BAD = "http://bad.test";
const BAD2 = "http://bad2.test";
const policy = { canonicalOrigins: [ALLOWED] };

interface Internals {
  recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta?: { readonly page?: unknown; readonly provable: boolean; readonly target?: string; readonly owner?: string }): void;
  currentOriginPolicyKey(): string;
  currentOriginPolicy(): unknown;
  originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
  originPolicyTunnelRefusals: Map<string, { count: number; last: Record<string, unknown>; recent?: Record<string, unknown>[] }>;
  originPolicyDocumentLog: Map<string, { page?: unknown; owner?: string }[]>;
  originPolicyOperatorEvidence: Record<string, unknown>[];
  originPolicyProxy?: { server: string } | undefined;
  originPolicyProxyCredentials?: { username: string; password: string };
  startOriginPolicyProxy(policy: unknown, sessionId: string | undefined): Promise<unknown>;
  closeOriginPolicyProxy(): Promise<void>;
  getPage(): Promise<unknown>;
  replacedDocument(page: unknown): unknown;
  releaseContentHolds(...args: unknown[]): void;
  settleAntiBotChallenge(): Promise<void>;
  settleNewTab(followed: number): Promise<void>;
  snapshot(): Promise<unknown>;
  actionSnapshot(): Promise<unknown>;
  raceNativeDialog(task: Promise<unknown>): Promise<unknown>;
  consumeOriginPolicyDenials(clear?: boolean): Record<string, unknown>[];
  admitDownload(started: { url: string; pageUrl: string; declaredLength: number | undefined; page?: unknown }): unknown;
  noteNavigationTarget(page: unknown, target: string): void;
  fixPageOwners(): void;
  boundSessionId?: string;
  pageSessionId?: string;
  activeOriginPolicyKey?: string;
  tabManager?: unknown;
  context?: unknown;
  page?: unknown;
  contentScreenToken: object;
  lastEvidenceCounts: { repeats: number; background: number };
}

const okResponse = { status: () => 200, headers: () => ({}), url: () => `${ALLOWED}/page` };

interface StandInPage {
  url: () => string;
  goto: () => Promise<unknown>;
  evaluate: () => Promise<unknown>;
  reload: () => Promise<unknown>;
  isClosed: () => boolean;
  once?: (event: string, listener: () => void) => unknown;
  [key: string]: unknown;
}

const standIn = (url: string): StandInPage => ({ url: () => url, goto: async () => okResponse, reload: async () => okResponse, evaluate: async () => undefined, isClosed: () => false });

function rig(settle: (r: Rig) => Promise<unknown> = async () => okResponse, options: Record<string, unknown> = {}, engine: "chromium" | "firefox" | "webkit" = "chromium") {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine, ...options });
  const inner = provider as unknown as Internals;
  const state = { url: `${ALLOWED}/start`, closed: false };
  const page: StandInPage = { url: () => state.url, goto: () => settle(r), reload: () => settle(r), evaluate: async () => undefined, isClosed: () => state.closed };
  const otherPage = standIn(`${ALLOWED}/other`);
  const thirdPage = standIn(`${ALLOWED}/third`);
  /** A refused request as the route handler reports it: the engine's type, its tab, and whether it is provably a subresource or a subframe. */
  const record = (url: string, resourceType: string, on: unknown = page, provable: boolean = resourceType !== "document"): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { page: on, provable });
  /** A refusal the engine gave no tab for. */
  const recordNoTab = (url: string, resourceType: string): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { provable: false });
  const r = { provider, inner, page, otherPage, thirdPage, state, record, recordNoTab };
  inner.getPage = async () => page;
  inner.page = page;
  inner.activeOriginPolicyKey = inner.currentOriginPolicyKey();
  inner.replacedDocument = () => undefined;
  inner.releaseContentHolds = () => undefined;
  inner.settleAntiBotChallenge = async () => undefined;
  inner.settleNewTab = async () => undefined;
  inner.snapshot = async () => ({ ok: true });
  inner.actionSnapshot = async () => ({ ok: true });
  inner.tabManager = { ready: async () => undefined, list: () => [], activeTabId: () => undefined, reload: async () => [], navigateActive: async () => [], back: async () => [], forward: async () => [] };
  return r;
}
type Rig = ReturnType<typeof rig>;

const refused = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(BrowserOriginPolicyError);
const asModelCall = <T>(run: () => Promise<T>): Promise<T> => modelToolCalls.run(true, run);
const asHost = <T>(r: Rig, run: () => Promise<T>): Promise<T> => hostCalls.run(r.inner.contentScreenToken, run);
/** The runtime's own work on this provider, marked as the governed session marks its drives. */
const runtimeWork = <T>(r: Rig, run: () => Promise<T>): Promise<T> => runtimeCalls.run(r.inner.contentScreenToken, run);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const tunnelEntry = (r: Rig, url: string, resourceType?: string): Record<string, unknown> => r.inner.originPolicyDenial(policy, url, "route", undefined, resourceType);
/** Adds tunnel refusals to the record the provider holds, as the egress proxy would have recorded them (the count only grows). */
const setTunnel = (r: Rig, entries: Record<string, unknown>[]): void => {
  const key = r.inner.currentOriginPolicyKey();
  const before = r.inner.originPolicyTunnelRefusals.get(key);
  r.inner.originPolicyTunnelRefusals.set(key, { count: (before?.count ?? 0) + entries.length, last: entries.at(-1)!, recent: [...(before?.recent ?? []), ...entries] });
};

const proxies: Rig[] = [];
afterEach(async () => {
  await Promise.all(proxies.splice(0).map((r) => r.inner.closeOriginPolicyProxy()));
  vi.restoreAllMocks();
});

/**
 * Starts the real egress proxy of the rig and refuses a tunnel through it: the socket connects first (that is when its owner is read), `between`
 * runs, and only then do the CONNECT and its first bytes (a plain request to `host`) go out, so the refusal comes after the connection.
 */
async function refuseThroughProxy(r: Rig, host: string, between: () => void | Promise<void> = () => undefined): Promise<void> {
  if (r.inner.originPolicyProxy === undefined) {
    await r.inner.startOriginPolicyProxy(r.inner.currentOriginPolicy(), undefined);
    proxies.push(r);
  }
  const server = new URL(r.inner.originPolicyProxy!.server);
  const credentials = r.inner.originPolicyProxyCredentials!;
  const authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
  const socket = netConnect({ host: server.hostname, port: Number(server.port) });
  await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
  await sleep(30);
  await between();
  let text = "";
  const closed = new Promise<string>((resolve) => {
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (text.includes("\r\n\r\n") && !text.includes("|sent")) {
        text += "|sent";
        socket.write(`GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      }
    });
    socket.on("close", () => resolve(text));
    socket.on("error", () => undefined);
    setTimeout(() => socket.destroy(), 1_500);
  });
  socket.write(`CONNECT ${host}:80 HTTP/1.1\r\nHost: ${host}:80\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
  await closed;
  await sleep(30);
}

describe("r5 item 1: no-tab refusals are attributed by their connection's owner", () => {
  it("RED: a per-session connection's refusal is raised to its owner across a mid-call bindSession, and not to the session bound then", async () => {
    const r = rig();
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    await refuseThroughProxy(r, "bad.test", () => { r.provider.bindSession("B"); r.inner.pageSessionId = "B"; });
    // B was bound after the connection was made, before it was refused: the refusal is A's.
    await expect(r.provider.open({ url: `${ALLOWED}/b` })).resolves.toMatchObject({ ok: true });
    expect(JSON.stringify(r.inner.consumeOriginPolicyDenials())).not.toContain("bad.test");
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    const error = await r.provider.open({ url: `${ALLOWED}/a` }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD);
  });

  it("RED: a refusal of a shared tunnel raises an origin-free code to two sessions with a call in flight, and lists no origin to either", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const r = rig(async () => { await gate; return okResponse; });
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    const callA = r.provider.open({ url: `${ALLOWED}/a` }).then(() => undefined, (caught: unknown) => caught);
    await sleep(10);
    // Session B is bound while A's browser is still the live one: a connection made now could belong to either.
    r.provider.bindSession("B");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    const callB = r.provider.open({ url: `${ALLOWED}/b` }).then(() => undefined, (caught: unknown) => caught);
    await sleep(10);
    await refuseThroughProxy(r, "bad.test");
    release();
    const [errorA, errorB] = await Promise.all([callA, callB]);
    for (const error of [errorA, errorB]) {
      expect(error).toBeInstanceOf(BrowserOriginPolicyError);
      expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBeUndefined();
      expect(JSON.stringify((error as BrowserOriginPolicyError).denial)).not.toContain("bad.test");
      expect((error as BrowserOriginPolicyError).message).not.toContain("bad.test");
    }
    expect(JSON.stringify(r.inner.consumeOriginPolicyDenials())).not.toContain("bad.test");
    // The origin is kept only in the owner-less operator evidence.
    expect(JSON.stringify(r.inner.originPolicyOperatorEvidence)).toContain("bad.test");
  });

  it("guard: a refusal of the only session's connection raises to it with its origin, as before", async () => {
    const r = rig();
    await refuseThroughProxy(r, "bad.test");
    const error = await r.provider.open({ url: `${ALLOWED}/a` }).then(() => undefined, (caught: unknown) => caught);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD);
  });
});

describe("r5 item 2: the tunnel copy is skipped only for a refusal already raised to that owner, by origin and kind", () => {
  it("RED: an origin that was only passed over (a same-tab image), with its tunnel copy arriving later, raises", async () => {
    const r = rig();
    r.record(`${BAD}/pixel.png`, "image", r.page);
    await expect(r.provider.open({ url: `${ALLOWED}/1` })).resolves.toMatchObject({ ok: true });
    setTunnel(r, [tunnelEntry(r, `${BAD}/`)]);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
  });
  it("RED: the tunnel copy of an origin raised as an image is not skipped when the tunnel says it is a WebSocket", async () => {
    const r = rig();
    r.record(`${BAD}/pixel.png`, "image", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    setTunnel(r, [tunnelEntry(r, `${BAD}/`, "websocket")]);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
  });
  it("guard: the tunnel copy of an origin that was raised, of the same kind or of a kind the tunnel does not name, is skipped", async () => {
    const r = rig();
    r.record(`${BAD}/pixel.png`, "image", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    setTunnel(r, [tunnelEntry(r, `${BAD}/`, "image")]);
    await expect(r.provider.open({ url: `${ALLOWED}/2` })).resolves.toMatchObject({ ok: true });
    setTunnel(r, [tunnelEntry(r, `${BAD}/`, "image"), tunnelEntry(r, `${BAD}/`)]);
    await expect(r.provider.open({ url: `${ALLOWED}/3` })).resolves.toMatchObject({ ok: true });
  });
  it("guard (the per-candidate loop, fed with real tunnel records): [unknown, known] raises the unknown origin; [known, known] raises nothing", async () => {
    const r = rig();
    r.record(`${BAD}/doc`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    setTunnel(r, [tunnelEntry(r, `${BAD2}/`), tunnelEntry(r, `${BAD}/`)]);
    const error = await r.provider.open({ url: `${ALLOWED}/2` }).then(() => undefined, (caught: unknown) => caught);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD2);
    setTunnel(r, [tunnelEntry(r, `${BAD}/`), tunnelEntry(r, `${BAD}/`)]);
    await expect(r.provider.open({ url: `${ALLOWED}/3` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r5 guards that stayed green when their code was reverted", () => {
  it("guard (tunnel loop, entries no longer kept): when more tunnel refusals arrived than the record holds one by one, the call raises the last, even of an origin the owner was told", async () => {
    const r = rig();
    r.record(`${BAD}/doc`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    const key = r.inner.currentOriginPolicyKey();
    r.inner.originPolicyTunnelRefusals.set(key, { count: 5, last: tunnelEntry(r, `${BAD}/`), recent: [tunnelEntry(r, `${BAD}/`)] });
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
  });
  it("guard (the tunnel copy of a raised refusal is skipped, and only that): the same origin skips, another origin raises", async () => {
    const r = rig();
    r.record(`${BAD}/doc`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    setTunnel(r, [tunnelEntry(r, `${BAD}/`)]);
    await expect(r.provider.open({ url: `${ALLOWED}/2` })).resolves.toMatchObject({ ok: true });
    setTunnel(r, [tunnelEntry(r, `${BAD2}/`)]);
    await refused(r.provider.open({ url: `${ALLOWED}/3` }));
  });
  it("guard (an error document stands for the refused address it replaced): with nothing else recorded, a chrome-error document for a refused target raises, and one for an allowed target does not", async () => {
    const refusedTarget = rig(async (rr) => { rr.state.url = "chrome-error://chromewebdata/"; rr.inner.noteNavigationTarget(rr.page, `${BAD}/landing`); return okResponse; });
    await refused(refusedTarget.provider.open({ url: `${ALLOWED}/page` }));
    const allowedTarget = rig(async (rr) => { rr.state.url = "chrome-error://chromewebdata/"; rr.inner.noteNavigationTarget(rr.page, `${ALLOWED}/landing`); return okResponse; });
    await expect(allowedTarget.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r5 the chrome-error target sources, through the recorder's own listeners", () => {
  /** A context that only keeps the handlers the recorder installs: the `requestfailed` listener and the route handler. */
  function installed(r: Rig) {
    const handlers: { requestfailed?: (request: unknown) => void; route?: (route: unknown) => Promise<void> } = {};
    const context = {
      on: (event: string, handler: (request: unknown) => void) => { if (event === "requestfailed") handlers.requestfailed = handler; },
      route: async (_pattern: string, handler: (route: unknown) => Promise<void>) => { if (handlers.route === undefined) handlers.route = handler; else handlers.route = handler; },
      routeWebSocket: async () => undefined,
      addInitScript: async () => undefined,
      exposeBinding: async () => undefined,
      pages: () => [],
    };
    const inner = r.inner as unknown as { originPolicyProxy?: unknown; installOriginBoundary(context: unknown, policy: unknown, sessionId?: string): Promise<void> };
    inner.originPolicyProxy = {};
    return { handlers, setup: () => inner.installOriginBoundary(context, r.inner.currentOriginPolicy()) };
  }
  const frameOf = (page: unknown) => { const frame: Record<string, unknown> = { page: () => page, parentFrame: () => null }; (page as Record<string, unknown>).mainFrame = () => frame; return frame; };
  it("RED-in-revert (the requestfailed listener): a failed navigation's address is remembered, so an error document for it raises with nothing else recorded", async () => {
    const r = rig(async (rr) => { rr.state.url = "chrome-error://chromewebdata/"; return okResponse; }, {}, "firefox");
    const { handlers, setup } = installed(r);
    await setup();
    const frame = frameOf(r.page);
    handlers.requestfailed?.({ isNavigationRequest: () => true, frame: () => frame, url: () => `${BAD}/landing` });
    const error = await r.provider.open({ url: `${ALLOWED}/page` }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD);
  });
  it("RED-in-revert (the record-time target): a refused document's address is remembered when it is recorded, so the tab that later sits on an error document raises on its next call", async () => {
    const r = rig(async () => okResponse, {}, "firefox");
    const { handlers, setup } = installed(r);
    await setup();
    const frame = frameOf(r.page);
    const request = { url: () => `${BAD}/landing`, resourceType: () => "document", frame: () => frame };
    await handlers.route?.({ request: () => request, fulfill: async () => undefined, abort: async () => undefined, fallback: async () => undefined });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
    r.page.goto = async () => { r.state.url = "chrome-error://chromewebdata/"; return okResponse; };
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });
});

describe("r5 item 3: Chromium background traffic", () => {
  it("RED (a): a Chromium that holds an origin policy is launched with its background networking off, every flag named", async () => {
    const launched: string[][] = [];
    vi.spyOn(chromium, "launch").mockImplementation((async (options: { args?: string[] } = {}) => {
      launched.push([...(options.args ?? [])]);
      throw new Error("launch stopped for the test");
    }) as never);
    const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine: "chromium", launchOptions: { args: ["--lang=en"] } });
    await expect(provider.open({ url: `${ALLOWED}/page` })).rejects.toThrow("launch stopped for the test");
    const args = launched[0]!;
    for (const flag of [
      "--disable-background-networking", "--disable-component-update", "--disable-component-extensions-with-background-pages", "--safebrowsing-disable-auto-update",
      "--disable-client-side-phishing-detection", "--disable-domain-reliability", "--disable-sync", "--no-pings", "--metrics-recording-only", "--disable-breakpad", "--no-default-browser-check"
    ]) expect(args, flag).toContain(flag);
    expect(args).toContain("--lang=en");
    await provider.close();
  });
  it("RED (b): a bare tunnel to a service host is not reported and is counted without its value; a page-made request to it raises", async () => {
    const r = rig();
    setTunnel(r, [tunnelEntry(r, "https://www.google.com/"), tunnelEntry(r, "https://content-autofill.googleapis.com/")]);
    await expect(r.provider.open({ url: `${ALLOWED}/1` })).resolves.toMatchObject({ ok: true });
    expect(r.inner.consumeOriginPolicyDenials()).toEqual([]);
    expect(r.inner.lastEvidenceCounts.background).toBe(2);
    // A page's own request to the same host is judged like any other: from another tab it raises, and so does a tunnel that names a request type.
    r.record("https://fonts.googleapis.com/css", "fetch", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
    setTunnel(r, [tunnelEntry(r, "https://www.google.com/"), tunnelEntry(r, "https://www.google.com/", "fetch")]);
    await refused(r.provider.open({ url: `${ALLOWED}/3` }));
  });
  it("RED (b, real proxy): the request to a service host is still refused, and the allowlist reports nothing for it", async () => {
    const r = rig();
    await refuseThroughProxy(r, "www.google.com");
    const key = r.inner.currentOriginPolicyKey();
    expect(r.inner.originPolicyTunnelRefusals.get(key)?.count).toBe(1);
    await expect(r.provider.open({ url: `${ALLOWED}/1` })).resolves.toMatchObject({ ok: true });
    expect(r.inner.consumeOriginPolicyDenials()).toEqual([]);
    expect(r.inner.lastEvidenceCounts.background).toBe(1);
  });
});

describe("r5 item 4: a provable refusal is never silently replaced", () => {
  it("RED: on another tab, refuse beacon A (told), then a new-origin image B, then beacon A again: the next call raises B", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD2}/x`, "image", r.otherPage);
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    const error = await r.provider.open({ url: `${ALLOWED}/2` }).then(() => undefined, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD2);
  });
  it("guard (the owner's case; passes at BASE too, where only same-tab replacement was wrong): a new origin refused on tab A, then a told repeat on tab B: the call reports the refusal", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD2}/x`, "image", r.thirdPage);
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    const error = await r.provider.open({ url: `${ALLOWED}/2` }).then(() => undefined, (caught: unknown) => caught);
    expect((error as BrowserOriginPolicyError).denial.targetOrigin).toBe(BAD2);
  });
  it("RED: the same refusal again replaces only its own entry: the log holds one entry per (tab, origin, kind)", async () => {
    const r = rig();
    for (let index = 0; index < 5; index += 1) r.record(`${BAD}/x${index}`, "image", r.otherPage);
    r.record(`${BAD2}/x`, "image", r.otherPage);
    r.record(`${BAD}/y`, "ping", r.otherPage);
    const entries = r.inner.originPolicyDocumentLog.get(r.inner.currentOriginPolicyKey()) ?? [];
    expect(entries.length).toBe(3);
  });
  it("guard: a told repeat from a tab the call is not on does not fail the call, and an exact repeat of a told refusal raises nothing new", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await expect(r.provider.open({ url: `${ALLOWED}/2` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r5 item 5: every record is owned when it is made", () => {
  /** A call a dialog returned early, whose interrupted action later ends on a refused page: the orphan records that refusal through the call's own path. */
  const detachedLate = async (): Promise<{ r: Rig; land: () => void }> => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const refusedPage = { status: () => 451, headers: () => ({ "content-security-policy": ORIGIN_DENIAL_CSP }), url: () => `${BAD}/landed` };
    let gone = false;
    const r = rig(async () => { if (gone) return okResponse; gone = true; await gate; return refusedPage; });
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    let first = true;
    const realRace = r.inner.raceNativeDialog.bind(r.inner);
    r.inner.raceNativeDialog = async (task) => {
      if (first) { first = false; void task.then(() => undefined, () => undefined); return undefined; }
      return realRace(task);
    };
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    return { r, land: release };
  };
  it("RED: a refusal that lands after the dialog early return and after bindSession('B') is raised by A's next call, not B's, and B's snapshot does not list it", async () => {
    const { r, land } = await detachedLate();
    r.provider.bindSession("B");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    land();
    await sleep(30);
    expect(r.inner.consumeOriginPolicyDenials()).toEqual([]);
    await expect(r.provider.open({ url: `${ALLOWED}/b` })).resolves.toMatchObject({ ok: true });
    r.provider.bindSession("A");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    await refused(r.provider.open({ url: `${ALLOWED}/a` }));
  });
  it("RED: a download refusal timer-started from A's page after bindSession('B') is A's: raised by A's next call, not B's, not in B's snapshot", async () => {
    const r = rig();
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.fixPageOwners();
    r.provider.bindSession("B");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    const admitted = r.inner.admitDownload({ url: `${BAD}/f.bin`, pageUrl: `${ALLOWED}/start`, declaredLength: undefined, page: r.page }) as { sessionId?: string; refusal?: unknown };
    expect(admitted.refusal).toBeDefined();
    expect(admitted.sessionId).toBe("A");
    expect(r.inner.consumeOriginPolicyDenials()).toEqual([]);
    await expect(r.provider.open({ url: `${ALLOWED}/b` })).resolves.toMatchObject({ ok: true });
    r.provider.bindSession("A");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    await refused(r.provider.open({ url: `${ALLOWED}/a` }));
  });
});

describe("r5 review: evidence and the address backstop belong to the call's session", () => {
  it("RED: a snapshot taken after another session was bound mid-call lists only its own session's evidence and leaves the other's", async () => {
    const r = rig(async (rr) => {
      rr.provider.bindSession("B");
      rr.inner.recordOriginPolicyDenial(rr.inner.currentOriginPolicyKey(), rr.inner.originPolicyDenial(policy, `${BAD2}/b.png`, "route", undefined, "image"), { page: rr.thirdPage, provable: true, owner: "B" });
      return okResponse;
    });
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    r.inner.recordOriginPolicyDenial(r.inner.currentOriginPolicyKey(), r.inner.originPolicyDenial(policy, `${BAD}/a.png`, "route", undefined, "image"), { page: r.page, provable: true, owner: "A" });
    let listed: Record<string, unknown>[] = [];
    r.inner.snapshot = async () => { listed = r.inner.consumeOriginPolicyDenials(); return { ok: true }; };
    await expect(r.provider.open({ url: `${ALLOWED}/a` })).resolves.toMatchObject({ ok: true });
    expect(listed.map((denial) => denial.targetOrigin)).toEqual([BAD]);
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    expect(r.inner.consumeOriginPolicyDenials().map((denial) => denial.targetOrigin)).toEqual([BAD2]);
  });
  it("RED: a take-over's snapshot leaves the agent's evidence for the agent", async () => {
    const r = rig();
    r.record(`${BAD}/pixel.png`, "image", r.page);
    // The evidence a snapshot reads inside a take-over's window (its tab verbs return one) is read, not cleared.
    const withCall = (r.inner as unknown as { withCall<T>(kind: string, run: () => Promise<T>): Promise<T> }).withCall.bind(r.inner);
    const listed = await withCall("human", async () => r.inner.consumeOriginPolicyDenials());
    expect(listed.length).toBe(1);
    expect(r.inner.consumeOriginPolicyDenials().length).toBe(1);
  });
  it("RED: another session's page that sits on a refused address when it is bound mid-call is not the backstop of this call", async () => {
    const other = standIn(`${BAD2}/landing`);
    const r = rig(async (rr) => {
      rr.provider.bindSession("B");
      rr.inner.pageSessionId = "B";
      rr.inner.page = other;
      return okResponse;
    });
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    await expect(r.provider.open({ url: `${ALLOWED}/a` })).resolves.toMatchObject({ ok: true });
  });
  it("guard: the same address on the call's own session's live page is the backstop and raises", async () => {
    const other = standIn(`${BAD2}/landing`);
    const r = rig(async (rr) => { rr.inner.page = other; return okResponse; });
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    await refused(r.provider.open({ url: `${ALLOWED}/a` }));
  });
  it("RED: bounded state covers the evidence, cursors and tunnel records of an owner past the cap, not only its log", async () => {
    const r = rig();
    const key = r.inner.currentOriginPolicyKey();
    for (let index = 0; index < 70; index += 1) {
      r.provider.bindSession(`t${index}`);
      r.inner.recordOriginPolicyDenial(key, r.inner.originPolicyDenial(policy, `${BAD}/o${index}`, "route", undefined, "image"), { page: standIn(`${ALLOWED}/q${index}`), provable: true, owner: `t${index}` });
    }
    const held = (map: Map<string, unknown>): number => [...map.keys()].filter((entry) => entry.startsWith(key)).length;
    expect(held((r.inner as unknown as { originPolicyDenials: Map<string, unknown> }).originPolicyDenials)).toBeLessThanOrEqual(64);
  });
});

describe("r5 item 6: unmarked runtime and session calls are not the agent", () => {
  /** The governed session provider over the rig's provider: its `navigate` and `act` are the runtime's own, with no mark from the caller. */
  async function governed(r: Rig) {
    const recorder = createPlaywrightBrowserSessionProvider({ page: r.provider as unknown as BrowserPageSource, artifactSink: createInMemoryBrowserArtifactSink(), clock: () => 0 });
    const driver = createDrivingBrowserSessionProvider({ recorder, tools: r.provider as OmegaPlaywrightBrowserToolsProvider });
    await driver.ensureOpen("session-1", createAgentProcessRef({ id: "driver", agentId: "browser-test", agentName: "Browser test" }));
    return driver;
  }
  it("RED: the governed session's navigate between two model calls leaves the refusal pending for the next model call", async () => {
    const r = rig();
    Object.assign(r.page, { title: async () => "t", locator: () => ({ innerText: async () => "x" }) });
    const driver = await governed(r);
    await expect(asModelCall(() => r.provider.open({ url: `${ALLOWED}/1` }))).resolves.toMatchObject({ ok: true });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await driver.navigate("session-1", { url: `${ALLOWED}/detour` }).catch(() => undefined);
    await refused(asModelCall(() => r.provider.open({ url: `${ALLOWED}/2` })));
  });
  it("RED: the governed session's act (a scroll, which drives the page) between two model calls does the same", async () => {
    const r = rig();
    Object.assign(r.page, { title: async () => "t", locator: () => ({ innerText: async () => "x" }), mouse: { wheel: async () => undefined } });
    const driver = await governed(r);
    await expect(asModelCall(() => r.provider.open({ url: `${ALLOWED}/1` }))).resolves.toMatchObject({ ok: true });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await driver.act("session-1", { action: "scroll", direction: "down" }).catch(() => undefined);
    await refused(asModelCall(() => r.provider.open({ url: `${ALLOWED}/2` })));
  });
  it("RED: a refusal that a runtime call raises is not noted as told: the model call still gets it, and its repeat after that does not fail", async () => {
    const r = rig();
    const driver = await governed(r);
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await driver.navigate("session-1", { url: `${ALLOWED}/detour` }).catch(() => undefined);
    await refused(asModelCall(() => r.provider.open({ url: `${ALLOWED}/1` })));
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await expect(asModelCall(() => r.provider.open({ url: `${ALLOWED}/2` }))).resolves.toMatchObject({ ok: true });
  });
  it("guard (the runtime's own mark): work marked with `runtimeCalls` has the host's window; a call inside a model tool call stays the agent's", async () => {
    const r = rig();
    r.record(`${BAD}/late`, "document", r.otherPage);
    await runtimeWork(r, async () => { await r.provider.open({ url: `${ALLOWED}/detour` }).catch(() => undefined); });
    await refused(asModelCall(() => runtimeWork(r, () => r.provider.open({ url: `${ALLOWED}/2` }))));
  });
});

describe("r5 item 7: the repeat limit covers every kind", () => {
  it("RED: a background tab's WebSocket refused every 50 ms fails one agent call, later calls succeed, and a second origin still raises", async () => {
    const r = rig();
    r.record(`${BAD}/socket`, "websocket", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    for (let call = 2; call < 6; call += 1) {
      await sleep(50);
      r.record(`${BAD}/socket`, "websocket", r.otherPage);
      await expect(r.provider.open({ url: `${ALLOWED}/${call}` })).resolves.toMatchObject({ ok: true });
    }
    r.record(`${BAD2}/socket`, "websocket", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/6` }));
  });
  it("RED: a background tab's document, popup-from-tab, download and untyped repeats each raise once", async () => {
    for (const kind of ["document", "download", "unknown"]) {
      const r = rig();
      r.record(`${BAD}/x`, kind, r.otherPage, false);
      await refused(r.provider.open({ url: `${ALLOWED}/1` }));
      r.record(`${BAD}/x`, kind, r.otherPage, false);
      await expect(r.provider.open({ url: `${ALLOWED}/2` }), kind).resolves.toMatchObject({ ok: true });
    }
  });
  it("guard: a different kind or origin of the same tab is never suppressed, and the call's own tab and a tab the engine did not name always raise", async () => {
    const r = rig();
    r.record(`${BAD}/socket`, "websocket", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD}/socket`, "document", r.otherPage, false);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
    r.record(`${BAD}/own`, "document", r.page, false);
    await refused(r.provider.open({ url: `${ALLOWED}/3` }));
    r.record(`${BAD}/own`, "document", r.page, false);
    await refused(r.provider.open({ url: `${ALLOWED}/4` }));
    r.recordNoTab(`${BAD}/pop`, "popup");
    await refused(r.provider.open({ url: `${ALLOWED}/5` }));
    r.recordNoTab(`${BAD}/pop`, "popup");
    await refused(r.provider.open({ url: `${ALLOWED}/6` }));
  });
});

describe("r5 item 8: the P3 items", () => {
  it("RED: a host read skips only what the agent was told: a refusal the agent passed over on its own tab is raised to a host read on another tab", async () => {
    const r = rig();
    await expect(asHost(r, () => r.provider.listTabs())).resolves.toBeDefined();
    r.record(`${BAD}/pixel.png`, "image", r.page);
    await expect(r.provider.open({ url: `${ALLOWED}/1` })).resolves.toMatchObject({ ok: true });
    r.inner.page = r.otherPage;
    await refused(asHost(r, () => r.provider.listTabs()));
  });
  it("RED: a provider read made with no mark is the agent's, whatever its name", async () => {
    const r = rig();
    Object.assign(r.page, { title: async () => "t", locator: () => ({ innerText: async () => "x" }) });
    await r.provider.open({ url: `${ALLOWED}/1` });
    const reads = [() => r.provider.pageTitle(), () => r.provider.pageText(), () => r.provider.listTabs()];
    for (const [index, read] of reads.entries()) {
      r.record(`http://late${index}.test/x`, "document", r.otherPage);
      await refused(read());
    }
  });
  it("RED: state kept per owner is bounded: 70 owners leave at most 64, and the dropped owner's next call raises", async () => {
    const r = rig();
    const key = r.inner.currentOriginPolicyKey();
    for (let index = 0; index < 70; index += 1) {
      r.provider.bindSession(`s${index}`);
      const page = standIn(`${ALLOWED}/p${index}`);
      r.inner.recordOriginPolicyDenial(key, r.inner.originPolicyDenial(policy, `${BAD}/o${index}`, "route", undefined, "image"), { page, provable: true, owner: `s${index}` });
    }
    const owners = new Set((r.inner.originPolicyDocumentLog.get(key) ?? []).map((entry) => entry.owner));
    expect(owners.size).toBeLessThanOrEqual(64);
    r.provider.bindSession("s0");
    r.inner.activeOriginPolicyKey = key;
    r.inner.pageSessionId = "s0";
    await refused(r.provider.open({ url: `${ALLOWED}/dropped` }));
  });
  it("RED: a closed page is released when it closes, not on the next record", async () => {
    const r = rig();
    const closeListeners: (() => void)[] = [];
    const closing = { ...standIn(`${ALLOWED}/closing`), once: (_event: string, listener: () => void) => { closeListeners.push(listener); } };
    let closed = false;
    closing.isClosed = () => closed;
    r.record(`${BAD}/pixel.png`, "image", closing);
    closed = true;
    for (const listener of closeListeners) listener();
    const entries = r.inner.originPolicyDocumentLog.get(r.inner.currentOriginPolicyKey()) ?? [];
    expect(entries.some((entry) => entry.page === closing)).toBe(false);
  });
  it("RED: repeats in the evidence are a value-free count per (origin, kind), not copies", async () => {
    const r = rig();
    for (let index = 0; index < 20; index += 1) r.record(`${BAD}/beacon${index}`, "ping", r.otherPage);
    r.record(`${BAD2}/img`, "image", r.otherPage);
    const evidence = r.inner.consumeOriginPolicyDenials();
    expect(evidence.length).toBe(2);
    expect(r.inner.lastEvidenceCounts.repeats).toBe(19);
    expect(JSON.stringify(evidence)).not.toContain("beacon");
  });
});
