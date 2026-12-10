// Which refusal an open() reports as ITS refusal. A refusal belongs to the navigation's document or its redirect
// chain; a subresource's or a frame's refusal is recorded and reported as evidence, and does not fail the open.
// Stand-in pages, no browser and no timing: the page is a plain object whose goto records the refusals that a real
// page's requests would, then settles or fails as the test says.
import { describe, expect, it } from "vitest";

import { BrowserOriginPolicyError, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import { ORIGIN_DENIAL_CSP } from "./origin-denial-document.js";

const ALLOWED = "http://ok.test";
const BAD = "http://bad.test";

interface Internals {
  recordOriginPolicyDenial(key: string, denial: Record<string, unknown>, meta?: { page?: unknown; provable: boolean }): void;
  page?: unknown;
  currentOriginPolicyKey(): string;
  originPolicyDenial(policy: unknown, value: string, phase: string, sessionId?: string, resourceType?: string): Record<string, unknown>;
  getPage(): Promise<unknown>;
  replacedDocument(page: unknown): unknown;
  settleAntiBotChallenge(): Promise<void>;
  snapshot(): Promise<unknown>;
}

const policy = { canonicalOrigins: [ALLOWED] };

function harness(goto: (record: (url: string, resourceType: string, meta?: { subframe?: boolean }) => void) => Promise<unknown>) {
  const provider = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [ALLOWED] });
  const inner = provider as unknown as Internals;
  const record = (url: string, resourceType: string, meta?: { subframe?: boolean }): void =>
    inner.recordOriginPolicyDenial(inner.currentOriginPolicyKey(), inner.originPolicyDenial(policy, url, "route", undefined, resourceType), { page: inner.page, provable: resourceType !== "document" || meta?.subframe === true });
  const page = { url: () => "about:blank", goto: () => goto(record) };
  inner.getPage = async () => page;
  inner.page = page;
  inner.replacedDocument = () => undefined;
  inner.settleAntiBotChallenge = async () => undefined;
  inner.snapshot = async () => ({ ok: true });
  return provider;
}

const okResponse = { status: () => 200, headers: () => ({}) };
const denialResponse = { status: () => 451, headers: () => ({ "content-security-policy": ORIGIN_DENIAL_CSP }) };

describe("an open reports the refusal of its own document, not of a subresource or a frame", () => {
  it("a subresource refused while the document loads does not fail the open", async () => {
    const provider = harness(async (record) => { record(`${BAD}/pixel.png`, "image"); return okResponse; });
    await expect(provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });

  it("a navigation that fails for another reason does not raise a subresource refusal", async () => {
    const provider = harness(async (record) => { record(`${BAD}/pixel.png`, "image"); throw new Error("page.goto: Timeout 30000ms exceeded."); });
    await expect(provider.open({ url: `${ALLOWED}/page` })).rejects.toThrow("Timeout 30000ms exceeded.");
  });

  it("a frame refused while the document loads does not fail the open", async () => {
    const provider = harness(async (record) => { record(`${BAD}/framed`, "document", { subframe: true }); return okResponse; });
    await expect(provider.open({ url: `${ALLOWED}/page` })).resolves.toMatchObject({ ok: true });
  });

  it("a document refused on a redirect hop still fails the open with that refusal", async () => {
    const provider = harness(async (record) => { record(`${BAD}/landed`, "document"); return denialResponse; });
    const error = await provider.open({ url: `${ALLOWED}/hop` }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BrowserOriginPolicyError);
    expect((error as BrowserOriginPolicyError).denial).toMatchObject({ targetOrigin: BAD, resourceType: "document" });
  });

  it("a document whose navigation fails as blocked still fails the open with that refusal", async () => {
    const provider = harness(async (record) => { record(`${BAD}/landed`, "document"); throw new Error("page.goto: net::ERR_BLOCKED_BY_CLIENT at http://bad.test/landed"); });
    await expect(provider.open({ url: `${ALLOWED}/hop` })).rejects.toBeInstanceOf(BrowserOriginPolicyError);
  });
});
