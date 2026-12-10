/**
 * CORE-TAKEOVER-NET-R1 (contract r2 C5 with main C5 and fi-security E5; RESP-02 TNC-IF-04). The per-session take-over
 * container path presents the container's CDP credential ONLY through Playwright connectOverCDP({ headers }). The
 * credential reaches this provider as an own data property `cdpHeaders` of BrowserContainerAttachment (the EE registry
 * passes Core's non-enumerable BrowserSessionHandle.cdpHeaders through; CU-IMAGE-INTERFACE-r1 header
 * x-omega-cdp-token). It never enters the endpoint, the scope-key discovery request, the VNC projection or any thrown
 * error, and a malformed or accessor-backed header set is refused before any connection. The credential in these
 * tests is a canary generated at run time; Playwright and fetch are stubbed, so nothing leaves the process.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromium } from "playwright";
import {
  BrowserCdpAttachError,
  createOmegaPlaywrightBrowserToolsProvider,
  type BrowserContainerAttachment,
  type BrowserContainerResolver
} from "./index.js";

const TOKEN_HEADER = "x-omega-cdp-token";
const SESSION = "takeover-session";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

function attachmentWith(cdpHeaders: PropertyDescriptor | undefined): BrowserContainerAttachment {
  const attachment = {
    cdpEndpoint: "http://127.0.0.1:9",
    vncEndpoint: { host: "127.0.0.1", novncPort: 6080, cdpPort: 9 }
  };
  if (cdpHeaders !== undefined) Object.defineProperty(attachment, "cdpHeaders", cdpHeaders);
  return Object.freeze(attachment);
}

interface Attempt {
  readonly connects: readonly { readonly endpoint: string; readonly options: unknown }[];
  readonly fetchUrls: readonly string[];
  readonly fetchCredentialHeaders: readonly (string | null)[];
  readonly vnc: unknown;
  readonly error: unknown;
}

/** Bind a session whose resolver returns `attachment`, then drive the first page materialization once. */
async function attempt(attachment: BrowserContainerAttachment): Promise<Attempt> {
  const stateDirectory = await mkdtemp(path.join(tmpdir(), "omega-takeover-cdp-headers-"));
  cleanups.push(() => rm(stateDirectory, { recursive: true, force: true }));
  const resolver: BrowserContainerResolver = {
    resolve: async () => attachment,
    peek: () => attachment
  };
  const provider = createOmegaPlaywrightBrowserToolsProvider({ containerResolver: resolver, stateDirectory });
  cleanups.push(() => provider.close().catch(() => undefined));
  const fetchUrls: string[] = [];
  const fetchCredentialHeaders: (string | null)[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (input: unknown, init?: { headers?: unknown }) => {
    fetchUrls.push(String(input));
    fetchCredentialHeaders.push(new Headers((init?.headers ?? undefined) as never).get(TOKEN_HEADER));
    throw new TypeError("fetch failed");
  }) as never);
  const connects: { endpoint: string; options: unknown }[] = [];
  vi.spyOn(chromium, "connectOverCDP").mockImplementation((async (endpoint: unknown, options?: unknown) => {
    connects.push({ endpoint: String(endpoint), options });
    const presented = (options as { readonly headers?: Readonly<Record<string, string>> } | undefined)?.headers?.[TOKEN_HEADER] ?? "";
    // A transport that echoes what it was handed: the provider must not let that text through.
    throw new Error(`browserType.connectOverCDP: 403 Forbidden ${TOKEN_HEADER}: ${presented}`);
  }) as never);
  provider.bindSession(SESSION);
  const error = await provider.listTabs().then(() => undefined, (cause: unknown) => cause);
  return { connects, fetchUrls, fetchCredentialHeaders, vnc: provider.vncEndpoint(SESSION), error };
}

/** Everything an error carries as text: message, stack, JSON form, own fields and causes. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || value === undefined || seen.has(value)) return;
    if (typeof value !== "object" && typeof value !== "function") { parts.push(String(value)); return; }
    seen.add(value);
    try { parts.push(JSON.stringify(value) ?? ""); } catch { /* a cycle is still visited field by field */ }
    if (value instanceof Error) parts.push(String(value), value.stack ?? "");
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor !== undefined && "value" in descriptor) visit(descriptor.value, depth + 1);
    }
  };
  visit(error, 0);
  return parts.join("\n");
}

describe("CORE-TAKEOVER-NET-R1 per-session take-over CDP credential presentation", () => {
  it("TNB-01 C5/E5: the attachment's cdpHeaders reach connectOverCDP and nothing else, and the failure stays value-free", async () => {
    const canary = randomBytes(32).toString("hex");
    const headers = Object.freeze({ [TOKEN_HEADER]: canary });
    const result = await attempt(attachmentWith({ value: headers, enumerable: false }));
    expect(result.connects.length, "one CDP connection attempt").toBe(1);
    const options = result.connects[0]?.options as { readonly headers?: Readonly<Record<string, string>> } | undefined;
    expect(options?.headers?.[TOKEN_HEADER] === canary, "connectOverCDP received the credential header").toBe(true);
    expect(Object.keys(options?.headers ?? {})).toEqual([TOKEN_HEADER]);
    expect(result.connects[0]!.endpoint.includes(canary), "credential in the endpoint").toBe(false);
    expect(result.fetchUrls.some((url) => url.includes(canary)), "credential in a discovery URL").toBe(false);
    expect(result.fetchCredentialHeaders.every((value) => value === null), "credential on the scope-key lookup").toBe(true);
    expect(JSON.stringify(result.vnc ?? null).includes(canary), "credential in the VNC projection").toBe(false);
    expect(result.error instanceof BrowserCdpAttachError, "failure is the value-free CDP attach error").toBe(true);
    expect(errorText(result.error).includes(canary), "credential in the thrown error").toBe(false);
  });

  it("TNB-02 C5: an accessor-backed or malformed cdpHeaders is refused before any CDP connection", async () => {
    const canary = randomBytes(32).toString("hex");
    const refused: PropertyDescriptor[] = [
      { get: () => ({ [TOKEN_HEADER]: canary }), enumerable: false },
      { value: Object.freeze({ [TOKEN_HEADER]: `${canary}\r\nx-injected: 1` }), enumerable: false },
      { value: Object.freeze({ [TOKEN_HEADER]: 1 }), enumerable: false },
      { value: Object.freeze({ "bad header": canary }), enumerable: false },
      { value: Object.freeze([canary]), enumerable: false },
      { value: Object.freeze(Object.assign(Object.create({ inherited: "1" }) as object, { [TOKEN_HEADER]: canary })), enumerable: false },
      { value: null, enumerable: false }
    ];
    for (const [index, descriptor] of refused.entries()) {
      const result = await attempt(attachmentWith(descriptor));
      expect(result.connects.length, `case ${index}: no CDP connection`).toBe(0);
      expect(result.error instanceof BrowserCdpAttachError, `case ${index}: value-free refusal`).toBe(true);
      expect(errorText(result.error).includes(canary), `case ${index}: credential in the thrown error`).toBe(false);
      vi.restoreAllMocks();
    }
  });

  it("TNB-03 CONTROL: an attachment without cdpHeaders connects exactly as before (no options argument)", async () => {
    const result = await attempt(attachmentWith(undefined));
    expect(result.connects.length).toBe(1);
    expect(result.connects[0]!.options).toBeUndefined();
    expect(result.error instanceof BrowserCdpAttachError).toBe(true);
  });
});
