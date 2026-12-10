// Round 3: every origin denial recorded during a call's window fails the call, unless it is provably a subresource or a
// subframe of the tab the call started on (the engine's request type or frame, and the page compared by identity).
// Stand-in pages, no browser: the page is a plain object whose goto records what a real page's requests would.
import { describe, expect, it } from "vitest";

import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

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
  snapshot(): Promise<unknown>;
  actionSnapshot(): Promise<unknown>;
  raceNativeDialog(task: Promise<unknown>): Promise<unknown>;
  assertUrlAllowed(value: string): void;
  activeOriginPolicyKey?: string;
  tabManager?: unknown;
  context?: unknown;
  page?: unknown;
}

const okResponse = { status: () => 200, headers: () => ({}), url: () => `${ALLOWED}/page` };

function rig(settle: (r: Rig) => Promise<unknown>, engine: "chromium" | "firefox" | "webkit" = "chromium") {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine });
  const inner = provider as unknown as Internals;
  const state = { url: `${ALLOWED}/start` };
  const page = { url: () => state.url, goto: () => settle(r), reload: () => settle(r) };
  const otherPage = { url: () => `${ALLOWED}/other` };
  /** A refused request as the route handler reports it: the engine's type, and its tab. */
  const record = (url: string, resourceType: string, on: unknown = page): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { page: on, provable: resourceType !== "document" });
  const r = { provider, inner, page, otherPage, state, record };
  inner.getPage = async () => page;
  inner.page = page;
  inner.activeOriginPolicyKey = inner.currentOriginPolicyKey();
  inner.replacedDocument = () => undefined;
  inner.releaseContentHolds = () => undefined;
  inner.settleAntiBotChallenge = async () => undefined;
  inner.snapshot = async () => ({ ok: true });
  inner.actionSnapshot = async () => ({ ok: true });
  return r;
}
type Rig = ReturnType<typeof rig>;

describe("r3 A: a popup that navigates to a refused origin during an open", () => {
  it("fails the open, whether or not the popup's tab is known", async () => {
    const popup = {};
    const known = rig(async ({ record }) => { record(`${BAD}/popup`, "document", popup); return okResponse; });
    await expect(known.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    const unknown = rig(async ({ inner }) => {
      inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, `${BAD}/popup`, "route", undefined, "document"));
      return okResponse;
    });
    await expect(unknown.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });
});

describe("r3 B: a tab navigation during which the active tab changes", () => {
  it("raises the navigated tab's document refusal, though another tab is active when the call ends", async () => {
    const r = rig(async () => okResponse);
    r.inner.tabManager = {
      navigateActive: async () => { r.record(`${BAD}/landed`, "document"); r.inner.page = r.otherPage; return []; },
      back: async () => { r.record(`${BAD}/landed`, "document"); r.inner.page = r.otherPage; return []; },
      forward: async () => { r.record(`${BAD}/landed`, "document"); r.inner.page = r.otherPage; return []; },
      reload: async () => { r.record(`${BAD}/landed`, "document"); r.inner.page = r.otherPage; return []; },
    };
    const calls = [() => r.provider.navigateActiveTab(`${ALLOWED}/next`), () => r.provider.tabBack(), () => r.provider.tabForward(), () => r.provider.tabReload()];
    for (const call of calls) {
      r.inner.page = r.page;
      await expect(call()).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    }
  });
});

describe("r3 C: late refusals, and a tab opened on a refused address", () => {
  it("a refusal recorded after a call returned is raised by the next call", async () => {
    const r = rig(async () => okResponse);
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    r.record(`${BAD}/late`, "document");
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    // Raised once: the call after that is clean.
    await expect(r.provider.open({ url: `${ALLOWED}/third` })).resolves.toMatchObject({ ok: true });
  });

  it("a late same-tab image refusal is not pending", async () => {
    const r = rig(async () => okResponse);
    await r.provider.open({ url: `${ALLOWED}/page` });
    r.record(`${BAD}/pixel.png`, "image");
    await expect(r.provider.open({ url: `${ALLOWED}/again` })).resolves.toMatchObject({ ok: true });
  });

  it("openTab(url) to an address the policy refuses fails, with no record", async () => {
    const r = rig(async () => okResponse);
    r.inner.context = { pages: () => [] };
    r.inner.tabManager = { openTab: async () => [], navigateActive: async () => { r.state.url = `${BAD}/landed`; return []; } };
    await expect(r.provider.openTab(`${ALLOWED}/next`)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  it("a click that ends on a refused address fails", async () => {
    const r = rig(async () => okResponse);
    const run = (r.provider as unknown as { withOriginPolicyDenial<T>(op: () => Promise<T>, nav?: unknown, scope?: unknown): Promise<T> });
    await expect(run.withOriginPolicyDenial(async () => { r.state.url = `${BAD}/landed`; return undefined; }, undefined, { page: r.page })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });
});

describe("r3: the log, the dialog and the tunnel", () => {
  it("more than 64 document refusals from other tabs during a call fail it", async () => {
    const r = rig(async ({ record, otherPage }) => { for (let index = 0; index < 70; index += 1) record(`${BAD}/tab-${index}`, "document", otherPage); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  it("a native dialog that returns the call early still raises a refusal recorded so far", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/landed`, "document"); return okResponse; });
    r.inner.raceNativeDialog = async () => undefined;
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  for (const engine of ["firefox", "webkit"] as const) {
    it(`${engine}: an egress tunnel refusal fails a call that otherwise succeeded`, async () => {
      const r = rig(async ({ inner }) => {
        const key = inner.currentOriginPolicyKey();
        inner.originPolicyTunnelRefusals.set(key, { count: 1, last: inner.originPolicyDenial(policy, "https://bad.test/", "route") });
        return okResponse;
      }, engine);
      await expect(r.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    });
  }
});

describe("r3 guards: a same-tab subresource or frame does not fail the call", () => {
  it("an image, a script and a frame refused on this tab do not fail an open or a reload", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/a.png`, "image"); record(`${BAD}/a.js`, "script"); record(`${BAD}/f`, "iframe-doc-in-subframe"); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    await expect(r.provider.navigate({ direction: "reload" })).resolves.toMatchObject({ ok: true });
  });
});
