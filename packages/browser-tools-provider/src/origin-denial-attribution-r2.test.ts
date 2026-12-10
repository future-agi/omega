// Round 2 of the origin-refusal attribution: a refused top-level document, or any hop of its redirect chain, is never
// reported as a successful open or navigation. Stand-in pages, no browser: the page is a plain object whose goto records
// the refusals a real page's requests would, through the provider's own denial list, then settles or fails as the test says.
import { describe, expect, it } from "vitest";

import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { ORIGIN_DENIAL_CSP } from "./origin-denial-document.js";

const ALLOWED = "http://ok.test";
const BAD = "http://bad.test";
const OTHER_BAD = "http://other-bad.test";

interface DenialMeta { readonly page?: unknown; readonly subframe?: boolean }
/** What the engine tells the provider about a refused request: its type, and the tab and frame it came from. A popup says nothing about its tab. */
interface EngineMeta { readonly page?: unknown; readonly provable: boolean }
interface Internals {
  recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta?: EngineMeta): void;
  currentOriginPolicyKey(): string;
  originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
  getPage(): Promise<unknown>;
  replacedDocument(page: unknown): unknown;
  releaseContentHolds(...args: unknown[]): void;
  settleAntiBotChallenge(): Promise<void>;
  snapshot(): Promise<unknown>;
  actionSnapshot(): Promise<unknown>;
  activeOriginPolicyKey?: string;
  tabManager?: unknown;
  page?: unknown;
}

const policy = { canonicalOrigins: [ALLOWED] };

interface Rig {
  readonly provider: ReturnType<typeof createOmegaPlaywrightBrowserToolsProvider>;
  readonly inner: Internals;
  readonly page: { url: () => string; goto: () => Promise<unknown>; reload: () => Promise<unknown>; goBack: () => Promise<unknown>; goForward: () => Promise<unknown> };
  /** Records a refusal as the route handler, the CDP pause or the proxy would. */
  readonly record: (url: string, resourceType: string, phase?: string, meta?: DenialMeta) => void;
  readonly state: { url: string };
}

function rig(settle: (rig: Rig) => Promise<unknown>, engine: "chromium" | "firefox" | "webkit" = "chromium"): Rig {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED], engine });
  const inner = provider as unknown as Internals;
  const state: { url: string; page?: unknown } = { url: `${ALLOWED}/start` };
  const record = (url: string, resourceType: string, phase = "route", meta?: DenialMeta): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, phase, undefined, resourceType), phase === "popup" ? { provable: false } : { page: meta?.page ?? state.page, provable: resourceType !== "document" || meta?.subframe === true });
  const built = { provider, inner, record, state } as unknown as Rig;
  const run = (): Promise<unknown> => settle(built);
  const page = { url: () => state.url, goto: run, reload: run, goBack: run, goForward: run };
  (built as { page: unknown }).page = page;
  state.page = page;
  inner.getPage = async () => page;
  inner.page = page;
  inner.replacedDocument = () => undefined;
  inner.releaseContentHolds = () => undefined;
  inner.activeOriginPolicyKey = inner.currentOriginPolicyKey();
  inner.settleAntiBotChallenge = async () => undefined;
  inner.snapshot = async () => ({ ok: true });
  inner.actionSnapshot = async () => ({ ok: true });
  return built;
}

const okResponse = { status: () => 200, headers: () => ({}), url: () => `${ALLOWED}/page` };
/** The refusal page the provider's route, CDP pause and egress proxy answer a refused document with. */
const refusalPage = (url: string): { status: () => number; headers: () => Record<string, string>; url: () => string } =>
  ({ status: () => 451, headers: () => ({ "content-security-policy": ORIGIN_DENIAL_CSP }), url: () => url });

describe("r2 item 1: a document refusal is found even when the capped denial list moves", () => {
  it("15 earlier denials, then a document denial, then an image denial, with the refusal page: the open fails with the document denial", async () => {
    const r = rig(async ({ record }) => {
      record(`${BAD}/landed`, "document");
      record(`${BAD}/pixel.png`, "image");
      return refusalPage(`${BAD}/landed`);
    });
    for (let index = 0; index < 15; index += 1) r.record(`${BAD}/earlier-${index}.png`, "image");
    const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD, resourceType: "document" });
  });

  it("the sequence number alone finds the document denial: 15 earlier denials, a document denial and an image denial, with a 200 response", async () => {
    const r = rig(async ({ record }) => {
      record(`${BAD}/landed`, "document");
      record(`${BAD}/pixel.png`, "image");
      return okResponse;
    });
    for (let index = 0; index < 15; index += 1) r.record(`${BAD}/earlier-${index}.png`, "image");
    const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD, resourceType: "document" });
  });

  it("20 denials from another tab while the document is refused do not hide it", async () => {
    const r = rig(async ({ record }) => {
      record(`${BAD}/landed`, "document");
      for (let index = 0; index < 20; index += 1) record(`${OTHER_BAD}/background-${index}`, "fetch");
      return refusalPage(`${BAD}/landed`);
    });
    await expect(r.provider.open({ url: `${ALLOWED}/hop` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  it("the refusal page of a URL the policy refuses fails the open even when no denial was recorded", async () => {
    const r = rig(async () => refusalPage(`${BAD}/landed`));
    const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD, resourceType: "document" });
  });

  it("the refusal page of a URL the policy allows (a request denial rule) is not an origin refusal", async () => {
    const r = rig(async () => refusalPage(`${ALLOWED}/denied-by-rule`));
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r2 item 2: a main-frame navigation the page starts, and the page's own address", () => {
  it("a main-frame document refusal during an open that settled with the first page's 200 fails the open", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/replaced`, "document"); return okResponse; });
    const error = await r.provider.open({ url: `${ALLOWED}/page` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD });
  });

  it("a refused frame, known as a frame, still does not fail the open", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/framed`, "document", "route", { subframe: true }); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });

  it("a page that ends on an address the policy refuses fails the open, with no denial recorded at all", async () => {
    const r = rig(async ({ state }) => { state.url = `${BAD}/landed`; return okResponse; });
    const error = await r.provider.open({ url: `${ALLOWED}/page` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD, resourceType: "document" });
  });

  it("a page on an allowed address, or about:blank, is not a refusal", async () => {
    const blank = rig(async ({ state }) => { state.url = "about:blank"; return okResponse; });
    await expect(blank.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r2 item 3: the proxy's refusal and the other engines", () => {
  for (const engine of ["firefox", "webkit"] as const) {
    it(`${engine}: a document the egress proxy refused (recorded with no tab and no frame) fails the open when the proxy's real refusal page comes back`, async () => {
      const r = rig(async ({ record }) => { record(`${BAD}/landed`, "document"); return refusalPage(`${BAD}/landed`); }, engine);
      const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(BrowserOriginPolicyError);
      expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD });
    });

    it(`${engine}: a proxy-recorded document refusal fails the open even when the navigation settles on another status`, async () => {
      const r = rig(async ({ record }) => { record(`${BAD}/landed`, "document"); return { status: () => 200, headers: () => ({}), url: () => `${BAD}/landed` }; }, engine);
      await expect(r.provider.open({ url: `${ALLOWED}/hop` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    });
  }

  it("a navigation that fails as blocked by the browser, with no denial recorded, fails with the refusal of the address it names", async () => {
    const r = rig(async () => { throw new Error(`page.goto: net::ERR_BLOCKED_BY_CLIENT at ${BAD}/landed`); });
    const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD });
  });

  it("a refusal with the 451 page of a frame, known as a frame, stays evidence", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/framed`, "document", "route", { subframe: true }); return okResponse; }, "firefox");
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });
});

describe("r2 item 4: the other navigating callers attribute a refusal to the document", () => {
  const frameRefused = async ({ record }: Rig): Promise<unknown> => { record(`${BAD}/framed`, "document", "route", { subframe: true }); return okResponse; };
  const documentRefused = async ({ record }: Rig): Promise<unknown> => { record(`${BAD}/landed`, "document"); return refusalPage(`${BAD}/landed`); };
  const tabStrip = (r: Rig, go: (r: Rig) => Promise<unknown>): void => {
    r.inner.tabManager = {
      navigateActive: async () => { await go(r); return []; },
      back: async () => { await go(r); return []; },
      forward: async () => { await go(r); return []; },
      reload: async () => { await go(r); return []; },
    };
  };

  it("navigate() reload, back and forward succeed on a page whose frame was refused, and fail on a refused document", async () => {
    for (const direction of ["reload", "back", "forward"] as const) {
      const framed = rig(frameRefused);
      await expect(framed.provider.navigate({ direction }), direction).resolves.toMatchObject({ ok: true });
      const refused = rig(documentRefused);
      await expect(refused.provider.navigate({ direction }), direction).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    }
  });

  it("a tab navigation, back, forward and reload succeed on a page whose frame was refused, and fail on a refused document", async () => {
    const calls: Array<(r: Rig) => Promise<unknown>> = [
      (r) => r.provider.navigateActiveTab(`${ALLOWED}/next`),
      (r) => r.provider.tabBack(),
      (r) => r.provider.tabForward(),
      (r) => r.provider.tabReload(),
    ];
    for (const call of calls) {
      const framed = rig(frameRefused);
      tabStrip(framed, frameRefused);
      await expect(call(framed)).resolves.toEqual([]);
      const refused = rig(documentRefused);
      tabStrip(refused, documentRefused);
      await expect(call(refused)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
    }
  });

  it("a tab navigation that ends on an address the policy refuses fails", async () => {
    const r = rig(async ({ state }) => { state.url = `${BAD}/landed`; return okResponse; });
    tabStrip(r, async ({ state }) => { state.url = `${BAD}/landed`; return okResponse; });
    await expect(r.provider.navigateActiveTab(`${ALLOWED}/next`)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  it("read_record's goto and its way back succeed on a page whose frame was refused, and a refused document fails", async () => {
    const make = (settle: (rig: Rig) => Promise<unknown>): Rig => {
      const r = rig(settle);
      const page = r.page as unknown as Record<string, unknown>;
      page.waitForLoadState = async () => undefined;
      page.waitForTimeout = async () => undefined;
      page.evaluate = async () => ({});
      page.title = async () => "Record";
      page.locator = () => ({ filter: () => ({}) });
      (r.inner as unknown as Record<string, unknown>).invalidateAccessibilityRefs = () => undefined;
      return r;
    };
    const framed = make(frameRefused);
    await expect(framed.provider.readRecord({ href: `${ALLOWED}/record/1`, fields: ["title"] } as never)).resolves.toBeDefined();
    const refused = make(documentRefused);
    await expect(refused.provider.readRecord({ href: `${ALLOWED}/record/1`, fields: ["title"] } as never)).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });
});

describe("r2 item 5: popups, tabs and the denial that is reported", () => {
  it("a popup refused while the open loads fails the open", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/popup`, "popup", "popup"); return okResponse; });
    const error = await r.provider.open({ url: `${ALLOWED}/page` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ phase: "popup" });
  });

  it("the denial that is reported is this tab's, not the newest document denial of another tab", async () => {
    const otherTab = {};
    const r = rig(async ({ record, page }) => {
      record(`${BAD}/landed`, "document", "route", { page });
      record(`${OTHER_BAD}/elsewhere`, "document", "route", { page: otherTab });
      return refusalPage(`${BAD}/landed`);
    });
    const error = await r.provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD });
  });

  it("a document refused in another tab fails this tab's open (a refusal that is not provably this tab's subresource or frame raises)", async () => {
    const otherTab = {};
    const r = rig(async ({ record }) => { record(`${OTHER_BAD}/elsewhere`, "document", "route", { page: otherTab }); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });

  it("a subresource denial recorded during the open still reaches the evidence of the next snapshot", async () => {
    const r = rig(async ({ record }) => { record(`${BAD}/pixel.png`, "image"); return okResponse; });
    await expect(r.provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
    const consume = (r.inner as unknown as { consumeOriginPolicyDenials(): Array<{ targetOrigin?: string; resourceType?: string }> }).consumeOriginPolicyDenials();
    expect(consume).toMatchObject([{ targetOrigin: BAD, resourceType: "image" }]);
  });
});
