// Round 3b: the gaps the round-3 re-lens found in the inverted rule. Stand-in pages, no browser.
//
// Each test names the gap it closes. "RED at BASE" tests fail on the round-3 code; "pin" tests pass there and fail when
// the code that implements the item is reverted (they cover what round 3 had no test for).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { hostCalls } from "./denial-callers.js";
import { ORIGIN_DENIAL_CSP } from "./origin-denial-document.js";
import { BrowserOriginPolicyError, OmegaPlaywrightBrowserToolsProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const ALLOWED = "http://ok.test";
const BAD = "http://bad.test";
const policy = { canonicalOrigins: [ALLOWED] };

interface EngineMeta { readonly page?: unknown; readonly provable: boolean }
interface Internals {
  recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta?: EngineMeta): void;
  currentOriginPolicyKey(): string;
  originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
  originPolicyTunnelRefusals: Map<string, { count: number; last: Record<string, unknown> }>;
  getPage(): Promise<unknown>;
  replacedDocument(page: unknown): unknown;
  releaseContentHolds(...args: unknown[]): void;
  settleAntiBotChallenge(): Promise<void>;
  settleNewTab(followed: number): Promise<void>;
  snapshot(): Promise<unknown>;
  actionSnapshot(): Promise<unknown>;
  raceNativeDialog(task: Promise<unknown>): Promise<unknown>;
  nativeDialogs: Map<string, unknown>;
  boundSessionId?: string;
  activeOriginPolicyKey?: string;
  assertUrlAllowed(value: string): void;
  tabManager?: unknown;
  context?: unknown;
  page?: unknown;
  agentInputLocked?: boolean;
}

const okResponse = { status: () => 200, headers: () => ({}), url: () => `${ALLOWED}/page` };

interface StandInPage {
  url: () => string;
  goto: () => Promise<unknown>;
  evaluate: () => Promise<unknown>;
  reload: () => Promise<unknown>;
  isClosed: () => boolean;
  [key: string]: unknown;
}

function rig(settle: (r: Rig) => Promise<unknown>, engine: "chromium" | "firefox" | "webkit" = "chromium") {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine });
  const inner = provider as unknown as Internals;
  const state = { url: `${ALLOWED}/start`, closed: false };
  const page: StandInPage = { url: () => state.url, goto: () => settle(r), reload: () => settle(r), evaluate: async () => undefined, isClosed: () => state.closed };
  const otherPage: StandInPage = { url: () => `${ALLOWED}/other`, goto: async () => okResponse, reload: async () => okResponse, evaluate: async () => undefined, isClosed: () => false };
  /** A refused request as the route handler reports it: the engine's type, and its tab. */
  const record = (url: string, resourceType: string, on: unknown = page, provable: boolean = resourceType !== "document"): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { page: on, provable });
  const wrappedSnapshot = inner.snapshot.bind(inner);
  const r = { provider, inner, page, otherPage, state, record, wrappedSnapshot };
  inner.getPage = async () => page;
  inner.page = page;
  inner.activeOriginPolicyKey = inner.currentOriginPolicyKey();
  inner.replacedDocument = () => undefined;
  inner.releaseContentHolds = () => undefined;
  inner.settleAntiBotChallenge = async () => undefined;
  inner.settleNewTab = async () => undefined;
  inner.snapshot = async () => ({ ok: true });
  inner.actionSnapshot = async () => ({ ok: true });
  return r;
}
type Rig = ReturnType<typeof rig>;

const refused = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(BrowserOriginPolicyError);

describe("r3b item 1: the dialog early return", () => {
  it("RED: a denial after the early return is not swallowed by the orphaned task; the next call raises it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gone = false;
    const r = rig(async ({ record }) => { if (gone) return okResponse; gone = true; await gate; record(`${BAD}/landed`, "document"); return okResponse; });
    let first = true;
    const realRace = r.inner.raceNativeDialog.bind(r.inner);
    r.inner.raceNativeDialog = async (task) => {
      if (first) { first = false; void task.then(() => undefined, () => undefined); return undefined; }
      return realRace(task);
    };
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });

  it("RED: handleDialog raises the denial of the action the dialog interrupted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gone = false;
    const r = rig(async ({ record }) => { if (gone) return okResponse; gone = true; await gate; record(`${BAD}/landed`, "document"); return okResponse; });
    let first = true;
    const realRace = r.inner.raceNativeDialog.bind(r.inner);
    r.inner.raceNativeDialog = async (task) => {
      if (first) { first = false; void task.then(() => undefined, () => undefined); return undefined; }
      return realRace(task);
    };
    await r.provider.open({ url: `${ALLOWED}/page` });
    const dialog = { type: () => "alert", message: () => "hi", accept: async () => { release(); }, dismiss: async () => undefined };
    r.inner.nativeDialogs.set("dialog_1", { dialog, page: r.page, sessionId: undefined });
    await refused(r.provider.handleDialog({ id: "dialog_1", accept: true }));
  });

  it("RED: a refused page the interrupted action ends on, found after the early return and before the call ends, is not lost to the orphan", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const refusedPage = { status: () => 451, headers: () => ({ "content-security-policy": ORIGIN_DENIAL_CSP }), url: () => `${BAD}/landed` };
    const r = rig(async () => { await gate; return refusedPage; });
    r.inner.raceNativeDialog = async (task) => { void task.then(() => undefined, () => undefined); return undefined; };
    r.inner.snapshot = async () => { release(); await new Promise((resolve) => setTimeout(resolve, 30)); return { ok: true }; };
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("RED: a dialog that is already pending when the call starts, with a refusal after it, is raised by the next call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gone = false;
    const r = rig(async ({ record }) => { if (gone) return okResponse; gone = true; await gate; record(`${BAD}/landed`, "document"); return okResponse; });
    r.inner.raceNativeDialog = async (task) => { void task.then(() => undefined, () => undefined); return undefined; };
    await r.provider.open({ url: `${ALLOWED}/page` });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });
});

describe("r3b item 2: the window covers the settle", () => {
  it("RED: open() raises a refusal that arrives during settleAntiBotChallenge", async () => {
    const r = rig(async () => okResponse);
    r.inner.settleAntiBotChallenge = async () => { r.record(`${BAD}/popup`, "document", r.otherPage); };
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("RED: click() raises when an auto-followed popup is refused during settleNewTab", async () => {
    const r = rig(async () => okResponse);
    const popup = { url: () => `${BAD}/popup`, isClosed: () => false };
    (r.page as Record<string, unknown>).mouse = { click: async () => undefined };
    r.inner.settleNewTab = async () => { r.record(`${BAD}/popup`, "document", popup); r.inner.page = popup; };
    await refused(r.provider.click({ x: 3, y: 4 }));
  });

  it("RED: click() raises when the followed tab is on a refused address after the settle, with no record at all", async () => {
    const r = rig(async () => okResponse);
    const popup = { url: () => `${BAD}/popup`, isClosed: () => false };
    (r.page as Record<string, unknown>).mouse = { click: async () => undefined };
    r.inner.settleNewTab = async () => { r.inner.page = popup; };
    await refused(r.provider.click({ x: 3, y: 4 }));
  });

  it("RED: navigate() raises a refusal that arrives while its result snapshot is taken", async () => {
    const r = rig(async () => okResponse);
    r.inner.actionSnapshot = async () => { r.record(`${BAD}/late`, "document"); return { ok: true }; };
    await refused(r.provider.navigate({ direction: "reload" }));
  });

  it("RED: read_record (selector) raises when the record page is refused during its load wait, though goBack returns to the list", async () => {
    const r = rig(async () => okResponse);
    const list = `${ALLOWED}/list`;
    r.state.url = list;
    const target = { count: async () => 1, click: async () => undefined };
    Object.assign(r.page, {
      locator: () => ({ filter: () => target }),
      waitForLoadState: async () => { r.state.url = `${BAD}/record`; },
      waitForTimeout: async () => undefined,
      evaluate: async () => ({ name: "value" }),
      title: async () => "t",
      goBack: async () => { r.state.url = list; return null; }
    });
    await refused(r.provider.readRecord({ selector: "a.row", fields: ["name"] }));
  });
});

describe("r3b item 3: every tool call raises a pending denial", () => {
  const exempt = new Set([
    "constructor", "close", "bindSession", "bindSessionAllowedOrigins", "canVnc", "vncEndpoint", "lockAgentInput", "unlockAgentInput", "isAgentInputLocked",
    "assertModelPixelPublication", "startReporter", "stopReporter", "currentUrl", "contentHolds", "contentHoldsOverflow", "restoreContentHolds", "hasPage",
    "canScreencast", "onDisconnect", "startScreencast", "stopScreencast", "activeTabId", "lastNavError", "subscribeTabs", "beginTaskEvidence",
    "currentNativeDialog", "downloadDiagnostics", "downloadsEnabled", "modelPixelGeneration", "contentScreenScope", "contentScreenPage",
    // Synchronous getters with no page action: nothing to wrap, nothing to judge.
    "secretsEnabled", "contentSecretHolds",
    // Whether the browser itself still answers, for whoever leaves it: no page action and no page text.
    "endWhenSilent", "answers",
    // The take-over UI's own calls: pending for the agent, not for them (item 6).
    "dispatchInput", "openTab", "closeTab", "navigateActiveTab", "tabBack", "tabForward", "tabReload", "tabStop"
  ]);
  /** The public methods of the provider, read from its source: a method with no `private` modifier. */
  const publicMethods = (): string[] => {
    const source = readFileSync(fileURLToPath(new URL("./index.ts", import.meta.url)), "utf8");
    const start = source.indexOf("export class OmegaPlaywrightBrowserToolsProvider {");
    const end = source.indexOf("\n}\n", start);
    const names = [...source.slice(start, end).matchAll(/^ {2}(?:async )?([A-Za-z_]\w*)\(/gmu)].map((match) => match[1]!);
    return [...new Set(names)].filter((name) => name !== "constructor" && !exempt.has(name));
  };

  it("RED: after a late refusal, each public call raises it, once, before it does anything", async () => {
    const names = publicMethods();
    expect(names.length).toBeGreaterThan(20);
    const failures: string[] = [];
    for (const name of names) {
      const r = rig(async () => okResponse);
      r.inner.tabManager = { ready: async () => undefined, list: () => [], activeTabId: () => undefined };
      r.record(`${BAD}/late`, "document");
      const outcome = await Promise.race([
        Promise.resolve().then(() => (name === "snapshot" ? r.wrappedSnapshot : ((r.provider as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[name]!).bind(r.provider))({}, 1, 2)).then(() => "resolved", (error: unknown) => error),
        new Promise((resolve) => setTimeout(() => resolve("timeout"), 500))
      ]);
      if (!(outcome instanceof BrowserOriginPolicyError)) failures.push(`${name}: ${outcome instanceof Error ? outcome.message : String(outcome)}`);
    }
    expect(failures).toEqual([]);
  });

  it("RED: browser_snapshot raises a late refusal instead of returning the refusal page", async () => {
    const r = rig(async () => okResponse);
    await r.provider.open({ url: `${ALLOWED}/page` });
    r.record(`${BAD}/late`, "document");
    await refused(r.wrappedSnapshot());
  });
});

describe("r3b item 4: tunnel refusals between calls", () => {
  for (const engine of ["firefox", "webkit"] as const) {
    it(`RED ${engine}: a tunnel refusal between two calls is raised by the second`, async () => {
      const r = rig(async () => okResponse, engine);
      await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
      const key = r.inner.currentOriginPolicyKey();
      r.inner.originPolicyTunnelRefusals.set(key, { count: 1, last: r.inner.originPolicyDenial(policy, "https://bad.test/", "route") });
      await refused(r.provider.open({ url: `${ALLOWED}/again` }));
      await expect(r.provider.open({ url: `${ALLOWED}/third` })).resolves.toMatchObject({ ok: true });
    });
  }

  it("RED: a tunnel refusal during a call that a dialog returned early is raised", async () => {
    const r = rig(async ({ inner }) => {
      inner.originPolicyTunnelRefusals.set(inner.currentOriginPolicyKey(), { count: 1, last: inner.originPolicyDenial(policy, "https://bad.test/", "route") });
      return okResponse;
    }, "firefox");
    r.inner.raceNativeDialog = async () => undefined;
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  // Round 4 (ruling a): Chromium's tunnel refusals raise like the other engines'; only Chromium's own connections to its search engine and services do not.
  it("chromium: a tunnel refusal of an origin no page was seen to request raises (round 4)", async () => {
    const r = rig(async () => okResponse);
    r.inner.originPolicyTunnelRefusals.set(r.inner.currentOriginPolicyKey(), { count: 3, last: r.inner.originPolicyDenial(policy, "https://bad.test/", "route") });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });

  it("chromium: a tunnel refusal to Chromium's own search-engine and service connections is not a page's refusal", async () => {
    const r = rig(async () => okResponse);
    r.inner.originPolicyTunnelRefusals.set(r.inner.currentOriginPolicyKey(), { count: 1, last: r.inner.originPolicyDenial(policy, "https://www.google.com/", "route") });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    r.inner.originPolicyTunnelRefusals.set(r.inner.currentOriginPolicyKey(), { count: 2, last: r.inner.originPolicyDenial(policy, "https://content-autofill.googleapis.com/", "route") });
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r3b item 5: identity is judged in the window, not at record time", () => {
  it("RED: an auto-followed popup's refused image raises, though the popup is the active tab when it is recorded", async () => {
    const popup = { url: () => `${ALLOWED}/popup`, isClosed: () => false };
    const r = rig(async ({ record, inner }) => { inner.page = popup; record(`${BAD}/pixel.png`, "image", popup); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("RED: a refused image of a tab that closed during the call raises", async () => {
    const r = rig(async ({ record, state }) => { record(`${BAD}/pixel.png`, "image"); state.closed = true; return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("pin (passes at the round-3 code too): a refused image whose request has no page raises", async () => {
    const r = rig(async ({ inner }) => { inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, `${BAD}/pixel.png`, "route", undefined, "image"), { provable: true }); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("guard: a refused image, script and frame of the same open tab do not fail the call, even when the tab is no longer the active one", async () => {
    const r = rig(async ({ record, inner, otherPage }) => { inner.page = otherPage; record(`${BAD}/a.png`, "image"); record(`${BAD}/a.js`, "script"); record(`${BAD}/f`, "document", r.page, true); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });

  it("guard: a hundred refused images of the same tab do not fail the call", async () => {
    const r = rig(async ({ record }) => { for (let index = 0; index < 100; index += 1) record(`${BAD}/${index}.png`, "image"); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r3b item 6: who a pending denial belongs to", () => {
  it("RED: a take-over tab verb does not consume the agent's pending denial", async () => {
    const r = rig(async () => okResponse);
    r.inner.tabManager = { reload: async () => [], back: async () => [], forward: async () => [], navigateActive: async () => [] };
    await r.provider.open({ url: `${ALLOWED}/page` });
    r.record(`${BAD}/late`, "document");
    await expect(r.provider.tabReload()).resolves.toEqual([]);
    await expect(r.provider.tabBack()).resolves.toEqual([]);
    await expect(r.provider.tabForward()).resolves.toEqual([]);
    await expect(r.provider.navigateActiveTab(`${ALLOWED}/next`)).resolves.toEqual([]);
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });

  it("RED: a refusal that a take-over call sees is still raised to the agent", async () => {
    const r = rig(async () => okResponse);
    r.inner.tabManager = { reload: async () => { r.record(`${BAD}/landed`, "document"); return []; } };
    await r.provider.open({ url: `${ALLOWED}/page` });
    await refused(r.provider.tabReload());
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });

  it("RED: a session with no policy of its own does not raise or consume another session's pending denial", async () => {
    const r = rig(async () => okResponse);
    r.inner.boundSessionId = "session-a";
    await r.provider.open({ url: `${ALLOWED}/page` });
    r.record(`${BAD}/late`, "document");
    r.inner.boundSessionId = "session-b";
    await expect(r.provider.open({ url: `${ALLOWED}/b` })).resolves.toMatchObject({ ok: true });
    r.inner.boundSessionId = "session-a";
    await refused(r.provider.open({ url: `${ALLOWED}/a` }));
  });
});

describe("r3b item 7: pins for what round 3 had no test for", () => {
  it("pin item 4 of the ruling: entries dropped from a full log make the call raise", async () => {
    const r = rig(async () => okResponse);
    r.inner.boundSessionId = "session-a";
    r.record(`${BAD}/mine`, "document");
    r.inner.boundSessionId = "session-b";
    for (let index = 0; index < 70; index += 1) r.record(`${BAD}/other-${index}`, "document", { url: () => "x", isClosed: () => false });
    r.inner.boundSessionId = "session-a";
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("pin: a refusal from a request with no frame or type (a worker) raises", async () => {
    const r = rig(async ({ inner }) => { inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, `${BAD}/w`, "route", undefined, "fetch")); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });

  it("pin: openTab(url) whose new tab is on a refused address fails with no record", async () => {
    const r = rig(async () => okResponse);
    const fresh = { url: () => `${BAD}/landed`, isClosed: () => false };
    const pages = [r.page];
    r.inner.context = { pages: () => pages };
    r.inner.tabManager = {
      openTab: async () => { pages.push(fresh as unknown as StandInPage); r.inner.page = fresh; return []; },
      navigateActive: async () => []
    };
    await refused(r.provider.openTab(`${ALLOWED}/next`));
  });

  it("pin: a click that ends on a refused address, with no record, fails", async () => {
    const r = rig(async () => okResponse);
    (r.page as Record<string, unknown>).mouse = { click: async () => { r.state.url = `${BAD}/landed`; } };
    await refused(r.provider.click({ x: 1, y: 2 }));
  });

  it("pin: read_record (selector) ending on a refused address after the click fails", async () => {
    const r = rig(async () => okResponse);
    const list = `${ALLOWED}/list`;
    r.state.url = list;
    const target = { count: async () => 1, click: async () => { r.state.url = `${BAD}/record`; } };
    Object.assign(r.page, {
      locator: () => ({ filter: () => target }),
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      evaluate: async () => ({ name: "value" }),
      title: async () => "t",
      goBack: async () => { r.state.url = list; return null; }
    });
    await refused(r.provider.readRecord({ selector: "a.row", fields: ["name"] }));
  });
});

describe("r3b self-review: host reads, session switch, preflight in an orphaned action", () => {
  it("RED: a host read (storageState, evidence capture) does not consume the agent's pending denial", async () => {
    const r = rig(async () => okResponse);
    (r.page as Record<string, unknown>).context = () => ({ storageState: async () => ({}) });
    r.inner.context = { storageState: async () => ({}) };
    await r.provider.open({ url: `${ALLOWED}/page` });
    r.record(`${BAD}/late`, "document");
    // A host read is marked by its caller (a session provider marks its reads), not recognised by its name.
    await hostCalls.run((r.provider as unknown as { contentScreenToken: object }).contentScreenToken, () => r.provider.storageState().catch(() => undefined));
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });

  it("RED: binding another session drops the previous session's active key, so the next window judges the new key", async () => {
    const r = rig(async () => okResponse);
    r.inner.activeOriginPolicyKey = "session:old";
    r.inner.boundSessionId = "old";
    r.provider.bindSession("new");
    expect(r.inner.activeOriginPolicyKey).toBeUndefined();
  });

  it("RED: a preflight refusal thrown inside an action a dialog took over is raised by the next call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gone = false;
    const r = rig(async ({ inner }) => { if (gone) return okResponse; gone = true; await gate; inner.assertUrlAllowed(`${BAD}/x`); return okResponse; });
    let first = true;
    const realRace = r.inner.raceNativeDialog.bind(r.inner);
    r.inner.raceNativeDialog = async (task) => {
      if (first) { first = false; void task.then(() => undefined, () => undefined); return undefined; }
      return realRace(task);
    };
    await r.provider.open({ url: `${ALLOWED}/page` });
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });
});
