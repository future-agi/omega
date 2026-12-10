// Round 4: the items of the round-3b re-lens (fi-security rulings 1-4, agreed defects 5-10). Stand-in pages, no browser, except where a test says otherwise.
//
// Each test says what it covers. "RED" tests fail on the round-3b code (BASE) and pass with the fix; "guard" tests pass at BASE and fail when the
// code of their item is reverted. Stand-ins are used where real Chromium cannot reproduce the path deterministically: a refusal that only the
// egress tunnel sees (a popup's first hop before its CDP session attaches, a worker or cross-process frame hop), and a chrome-error document.
import { describe, expect, it } from "vitest";

import { hostCalls, modelToolCalls } from "./denial-callers.js";
import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

const ALLOWED = "http://ok.test";
const BAD = "http://bad.test";
const BAD2 = "http://bad2.test";
const policy = { canonicalOrigins: [ALLOWED] };

interface Internals {
  recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta?: { readonly page?: unknown; readonly provable: boolean; readonly target?: string }): void;
  currentOriginPolicyKey(): string;
  originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
  originPolicyTunnelRefusals: Map<string, { count: number; last: Record<string, unknown> }>;
  originPolicyDocumentLog: Map<string, { page?: unknown; owner?: string }[]>;
  getPage(): Promise<unknown>;
  replacedDocument(page: unknown): unknown;
  releaseContentHolds(...args: unknown[]): void;
  settleAntiBotChallenge(): Promise<void>;
  settleNewTab(followed: number): Promise<void>;
  snapshot(): Promise<unknown>;
  actionSnapshot(): Promise<unknown>;
  consumeOriginPolicyDenials(): Record<string, unknown>[];
  noteNavigationTarget(page: unknown, target: string): void;
  boundSessionId?: string;
  pageSessionId?: string;
  activeOriginPolicyKey?: string;
  tabManager?: unknown;
  context?: unknown;
  page?: unknown;
  agentInputLocked?: boolean;
  acceptDownloadAttachment?: unknown;
  downloadQueue?: unknown;
  settleDownload?: unknown;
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

function rig(settle: (r: Rig) => Promise<unknown> = async () => okResponse, options: Record<string, unknown> = {}, engine: "chromium" | "firefox" | "webkit" = "chromium") {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine, ...options });
  const inner = provider as unknown as Internals;
  const state = { url: `${ALLOWED}/start`, closed: false };
  const page: StandInPage = { url: () => state.url, goto: () => settle(r), reload: () => settle(r), evaluate: async () => undefined, isClosed: () => state.closed };
  const otherPage: StandInPage = { url: () => `${ALLOWED}/other`, goto: async () => okResponse, reload: async () => okResponse, evaluate: async () => undefined, isClosed: () => false };
  /** A refused request as the route handler reports it: the engine's type, its tab, and whether it is provably a subresource or a subframe. */
  const record = (url: string, resourceType: string, on: unknown = page, provable: boolean = resourceType !== "document"): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { page: on, provable });
  const r = { provider, inner, page, otherPage, state, record };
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
/** A host read is marked by its caller: a session provider marks its reads; the method name decides nothing (round 5). */
const asHost = <T>(r: Rig, run: () => Promise<T>): Promise<T> => hostCalls.run((r.provider as unknown as { contentScreenToken: object }).contentScreenToken, run);

describe("r4 item 1: Chromium tunnel refusals raise", () => {
  const tunnel = (r: Rig, origin: string, count = 1): void => {
    r.inner.originPolicyTunnelRefusals.set(r.inner.currentOriginPolicyKey(), { count, last: r.inner.originPolicyDenial(policy, `${origin}/`, "route") });
  };
  it("RED: a popup's first-hop redirect refused only at the tunnel (stand-in: a tunnel record between two calls) raises on the next call, once", async () => {
    const r = rig();
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    tunnel(r, BAD);
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
    await expect(r.provider.open({ url: `${ALLOWED}/third` })).resolves.toMatchObject({ ok: true });
  });
  it("RED: a worker or cross-process-frame hop refused only at the tunnel (stand-in: a tunnel record inside the call) raises that call", async () => {
    const r = rig(async (rr) => { tunnel(rr, BAD); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });
  it("guard: a CDP copy and a tunnel copy of the same refusal raise once, in the call and on the next call", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/doc`, "document"); tunnel(rr, BAD); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
    r.page.goto = async () => okResponse;
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });
  it("guard: a late tunnel copy of a refusal the CDP path already raised does not raise again", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/doc`, "document"); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
    r.page.goto = async () => okResponse;
    tunnel(r, BAD);
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });
  it("RED: a tunnel refusal of another origin than the CDP copy raises (Chromium)", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/doc`, "document"); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
    r.page.goto = async () => okResponse;
    tunnel(r, BAD2);
    await refused(r.provider.open({ url: `${ALLOWED}/again` }));
  });
  it("RED: a chrome-error document for a refused target raises, matched by the target (stand-in: the failed navigation's address is noted)", async () => {
    const r = rig(async (rr) => { rr.state.url = "chrome-error://chromewebdata/"; rr.inner.noteNavigationTarget(rr.page, `${BAD}/landing`); return okResponse; });
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });
  it("guard (uses the new helper, so it fails at BASE): a chrome-error document whose target the policy allows does not raise", async () => {
    const r = rig(async (rr) => { rr.state.url = "chrome-error://chromewebdata/"; rr.inner.noteNavigationTarget(rr.page, `${ALLOWED}/landing`); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r4 item 2: the whole waitForDownload is inside the window", () => {
  const withQueue = (r: Rig, during: () => void, entry: boolean): void => {
    r.inner.acceptDownloadAttachment = async () => undefined;
    r.inner.downloadQueue = {
      attach: () => undefined,
      next: async () => { during(); return entry ? { download: {}, page: r.page, url: `${ALLOWED}/f`, refusal: undefined } : undefined; },
      release: async () => undefined,
    };
    r.inner.settleDownload = async () => ({ outcome: "downloaded" });
  };
  it("RED: a popup's document refusal during the wait raises, and wins over a download result", async () => {
    const r = rig();
    withQueue(r, () => r.record(`${BAD}/popup`, "document", r.otherPage), true);
    await refused(r.provider.waitForDownload({ timeoutMs: 50 }));
  });
  it("RED: a popup's document refusal during a wait that finds no download raises, not the timeout error", async () => {
    const r = rig();
    withQueue(r, () => r.record(`${BAD}/popup`, "document", r.otherPage), false);
    await refused(r.provider.waitForDownload({ timeoutMs: 50 }));
  });
  it("guard: a wait with no refusal returns its result", async () => {
    const r = rig();
    withQueue(r, () => undefined, true);
    await expect(r.provider.waitForDownload({ timeoutMs: 50 })).resolves.toMatchObject({ outcome: "downloaded" });
  });
});

describe("r4 item 3: a tab first opened inside a call is not adopted", () => {
  it("RED: a call that starts with no tab and opens one whose subresource is refused raises", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/pixel.png`, "image", rr.page); return okResponse; });
    r.inner.page = undefined;
    r.inner.getPage = async () => { r.inner.page = r.page; return r.page; };
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });
  it("RED: a call that starts on another session's tab opens its own and a refused subresource of it raises", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/pixel.png`, "image", rr.page); return okResponse; });
    r.inner.boundSessionId = "B";
    r.inner.pageSessionId = undefined;
    await refused(r.provider.open({ url: `${ALLOWED}/page` }));
  });
  it("guard: with a tab of its own from the start, a same-tab refused image does not fail the call", async () => {
    const r = rig(async (rr) => { rr.record(`${BAD}/pixel.png`, "image", rr.page); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r4 item 4: a late event belongs to its page's session", () => {
  const bound = (): { r: Rig; pageA: StandInPage } => {
    const r = rig();
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    return { r, pageA: r.page };
  };
  it("RED: A's late refusal that lands after bindSession('B') is not raised by B's next call", async () => {
    const { r, pageA } = bound();
    r.provider.bindSession("B");
    r.record(`${BAD}/late`, "document", pageA);
    await expect(r.provider.open({ url: `${ALLOWED}/b` })).resolves.toMatchObject({ ok: true });
  });
  it("RED: A's late refusal that lands after bindSession('B') is raised by A's next call", async () => {
    const { r, pageA } = bound();
    r.provider.bindSession("B");
    r.record(`${BAD}/late`, "document", pageA);
    r.provider.bindSession("A");
    await refused(r.provider.open({ url: `${ALLOWED}/a` }));
  });
  it("RED: B's evidence snapshot does not list A's refused origins", async () => {
    const { r, pageA } = bound();
    r.provider.bindSession("B");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    r.record(`${BAD}/late`, "document", pageA);
    expect(r.inner.consumeOriginPolicyDenials()).toEqual([]);
    r.provider.bindSession("A");
    r.inner.activeOriginPolicyKey = r.inner.currentOriginPolicyKey();
    expect(r.inner.consumeOriginPolicyDenials().map((denial) => denial.targetOrigin)).toEqual([BAD]);
  });
});

describe("r4 item 5: host and runtime calls have their own cursor", () => {
  it("RED: a host listTabs between two agent calls leaves the agent's pending refusal for the agent's next call", async () => {
    const r = rig();
    await expect(r.provider.open({ url: `${ALLOWED}/one` })).resolves.toMatchObject({ ok: true });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await hostCalls.run((r.provider as unknown as { contentScreenToken: object }).contentScreenToken, async () => {
      await r.provider.listTabs().catch(() => undefined);
    });
    await refused(r.provider.open({ url: `${ALLOWED}/two` }));
  });
  it("RED: a host navigate under hostNavigation does the same", async () => {
    const r = rig();
    await expect(r.provider.open({ url: `${ALLOWED}/one` })).resolves.toMatchObject({ ok: true });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await r.provider.hostNavigation(async () => { await r.provider.open({ url: `${ALLOWED}/host` }).catch(() => undefined); });
    await refused(r.provider.open({ url: `${ALLOWED}/two` }));
  });
  it("RED: a host read (pageText, pageTitle, snapshot) under hostNavigation does not consume the agent's refusal", async () => {
    const r = rig();
    Object.assign(r.page, { title: async () => "t", innerText: async () => "x", evaluate: async () => "x" });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await r.provider.hostNavigation(async () => {
      await r.provider.pageTitle().catch(() => undefined);
      await r.provider.pageText().catch(() => undefined);
    });
    await refused(r.provider.open({ url: `${ALLOWED}/two` }));
  });
  it("guard: a call inside a model tool call is the agent's even under hostNavigation", async () => {
    const r = rig();
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(asModelCall(() => r.provider.hostNavigation(() => r.provider.open({ url: `${ALLOWED}/two` }))));
  });
});

describe("r4 item 6: host reads raise only what is newer than the host's own cursor", () => {
  it("RED: the agent gets a refusal, then a host storageState read succeeds", async () => {
    const r = rig();
    r.inner.context = { storageState: async () => ({ cookies: [], origins: [] }) };
    await expect(asHost(r, () => r.provider.storageState())).resolves.toBeDefined();
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/agent` }));
    await expect(asHost(r, () => r.provider.storageState())).resolves.toBeDefined();
  });
  it("guard: a refusal the agent has not seen is raised by a host read, and the agent still gets it", async () => {
    const r = rig();
    r.inner.context = { storageState: async () => ({ cookies: [], origins: [] }) };
    await expect(asHost(r, () => r.provider.storageState())).resolves.toBeDefined();
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(asHost(r, () => r.provider.storageState()));
    await refused(r.provider.open({ url: `${ALLOWED}/agent` }));
  });
});

describe("r4 item 7: typeSecret is checked at the entry", () => {
  it("RED: with a pending refusal typeSecret raises, and the approval is never asked", async () => {
    let asked = 0;
    const r = rig(undefined, { secretResolver: async () => "v", confirmConsequential: async () => { asked += 1; return true; }, confirmPageContent: async () => { asked += 1; return true; } });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(r.provider.typeSecret({ name: "token", target: { selector: "#p" } } as never));
    expect(asked).toBe(0);
  });
});

describe("r4 item 8: a repeating refusal cannot livelock the agent", () => {
  it("RED: a background tab's beacon refused again and again fails the next agent call once, then later calls succeed", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    for (let call = 2; call < 6; call += 1) {
      r.record(`${BAD}/beacon`, "ping", r.otherPage);
      await expect(r.provider.open({ url: `${ALLOWED}/${call}` })).resolves.toMatchObject({ ok: true });
    }
  });
  it("guard: a refusal of a second origin still raises, and so does a second kind", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD2}/beacon`, "ping", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
    r.record(`${BAD}/img`, "image", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/3` }));
  });
  /** A popup refusal the engine gave no tab for. */
  const popup = (r: Rig, url: string): void => r.inner.recordOriginPolicyDenial(r.inner.currentOriginPolicyKey(), r.inner.originPolicyDenial(policy, url, "popup", undefined, "popup"), { provable: false });
  it("guard (round 5, item 7): a refusal on the call's own tab, and a popup from no tab the engine named, raise every time; a background tab's repeated document refusal raises once", async () => {
    const r = rig();
    r.record(`${BAD}/doc`, "document", r.page);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD}/doc`, "document", r.page);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
    popup(r, `${BAD}/pop`);
    await refused(r.provider.open({ url: `${ALLOWED}/3` }));
    popup(r, `${BAD}/pop`);
    await refused(r.provider.open({ url: `${ALLOWED}/4` }));
    r.record(`${BAD}/bg`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/5` }));
    r.record(`${BAD}/bg`, "document", r.otherPage);
    await expect(r.provider.open({ url: `${ALLOWED}/6` })).resolves.toMatchObject({ ok: true });
  });
  it("RED: host calls do not consume the refusal, and the repeats stay counted without a value in the evidence", async () => {
    const r = rig();
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await r.provider.hostNavigation(async () => { await r.provider.listTabs().catch(() => undefined); });
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD}/beacon`, "ping", r.otherPage);
    await expect(r.provider.open({ url: `${ALLOWED}/2` })).resolves.toMatchObject({ ok: true });
    // Round 5: the evidence lists the (origin, kind) once and counts the repeat without a value.
    const evidence = r.inner.consumeOriginPolicyDenials();
    expect(evidence.length).toBe(1);
    expect(JSON.stringify(evidence)).not.toContain("/beacon");
  });
});

describe("r4 item 9: the human cursor across take-overs", () => {
  it("RED: an agent call made while the agent is locked does not consume the human's cursor; the take-over's next call raises the late refusal", async () => {
    const r = rig();
    await expect(r.provider.tabReload()).resolves.toBeDefined();
    r.inner.agentInputLocked = true;
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(asModelCall(() => r.provider.open({ url: `${ALLOWED}/agent` })));
    await refused(r.provider.tabReload());
  });
  it("guard: a take-over tab action raises its own late refusal once and leaves the agent's for the agent", async () => {
    const r = rig();
    await expect(r.provider.tabReload()).resolves.toBeDefined();
    r.inner.agentInputLocked = true;
    r.record(`${BAD}/late`, "document", r.otherPage);
    await refused(r.provider.tabReload());
    await expect(r.provider.tabReload()).resolves.toBeDefined();
    r.inner.agentInputLocked = false;
    await refused(r.provider.open({ url: `${ALLOWED}/agent` }));
  });
});

describe("r4 item 10: bounded state", () => {
  it("RED: a closed page is not held by the denial log", async () => {
    const r = rig();
    const closing = { url: () => `${ALLOWED}/closing`, isClosed: () => true };
    r.record(`${BAD}/pixel.png`, "image", closing);
    r.record(`${BAD}/other.png`, "image", r.page);
    const entries = r.inner.originPolicyDocumentLog.get(r.inner.currentOriginPolicyKey()) ?? [];
    expect(entries.some((entry) => entry.page === closing)).toBe(false);
  });
  it("guard: after the cap of 64 refusals per owner a new refusal still raises, and the log holds at most 64 of that owner", async () => {
    const r = rig();
    for (let index = 0; index < 100; index += 1) r.record(`http://bad${index}.test/x`, "document", r.otherPage);
    const key = r.inner.currentOriginPolicyKey();
    expect((r.inner.originPolicyDocumentLog.get(key) ?? []).length).toBeLessThanOrEqual(64);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.record(`${BAD}/new`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
  });
  it("RED: another owner's flood does not push out an owner's refusal: each owner keeps its own 64", async () => {
    const r = rig();
    r.provider.bindSession("A");
    r.inner.pageSessionId = "A";
    const pageA = r.page;
    r.record(`${BAD}/a-first`, "document", pageA);
    r.provider.bindSession("B");
    const pageB: StandInPage = { ...r.otherPage };
    r.inner.pageSessionId = "B";
    for (let index = 0; index < 100; index += 1) r.record(`http://flood${index}.test/x`, "document", pageB);
    const entries = r.inner.originPolicyDocumentLog.get(r.inner.currentOriginPolicyKey()) ?? [];
    expect(entries.filter((entry) => entry.owner === "A").length).toBe(1);
    expect(entries.filter((entry) => entry.owner === "B").length).toBeLessThanOrEqual(64);
  });
});

describe("r4 self-review: paths the review found", () => {
  it("RED: a session provider's pageText, pageTitle and listTabs, marked as the host's by their caller, leave the agent's pending refusal for the agent", async () => {
    const r = rig();
    Object.assign(r.page, { title: async () => "t", innerText: async () => "x", evaluate: async () => "x" });
    r.record(`${BAD}/late`, "document", r.otherPage);
    await asHost(r, async () => {
      await r.provider.listTabs().catch(() => undefined);
      await r.provider.pageTitle().catch(() => undefined);
      await r.provider.pageText().catch(() => undefined);
    });
    await refused(asModelCall(() => r.provider.open({ url: `${ALLOWED}/two` })));
  });
  it("RED: two new tunnel refusals, the last of an origin the agent knows, still raise", async () => {
    const r = rig();
    r.record(`${BAD}/doc`, "document", r.otherPage);
    await refused(r.provider.open({ url: `${ALLOWED}/1` }));
    r.page.goto = async () => okResponse;
    const key = r.inner.currentOriginPolicyKey();
    r.inner.originPolicyTunnelRefusals.set(key, { count: 2, last: r.inner.originPolicyDenial(policy, `${BAD}/`, "route") });
    await refused(r.provider.open({ url: `${ALLOWED}/2` }));
  });
  it("RED: a download-kind refusal during a wait that returns a download without that refusal raises", async () => {
    const r = rig();
    r.inner.acceptDownloadAttachment = async () => undefined;
    r.inner.downloadQueue = { attach: () => undefined, next: async () => { r.record(`${BAD}/f.bin`, "download", r.otherPage); return { download: {}, page: r.page, url: `${ALLOWED}/f`, refusal: undefined }; }, release: async () => undefined };
    r.inner.settleDownload = async () => ({ outcome: "downloaded" });
    await refused(r.provider.waitForDownload({ timeoutMs: 50 }));
  });
  it("guard: a refused download reported in the result of the wait does not fail that call, and fails the next one", async () => {
    const r = rig();
    r.inner.acceptDownloadAttachment = async () => undefined;
    r.inner.downloadQueue = { attach: () => undefined, next: async () => { r.record(`${BAD}/f.bin`, "download", r.otherPage); return { download: {}, page: r.page, url: `${BAD}/f`, refusal: undefined }; }, release: async () => undefined };
    r.inner.settleDownload = async () => ({ outcome: "origin_denied" });
    await expect(r.provider.waitForDownload({ timeoutMs: 50 })).resolves.toMatchObject({ outcome: "origin_denied" });
    await refused(r.provider.open({ url: `${ALLOWED}/next` }));
  });
});
