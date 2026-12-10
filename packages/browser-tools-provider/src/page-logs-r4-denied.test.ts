import { describe, expect, it, vi } from "vitest";

import { buildBrowserNetworkRequestsResult, normalizeBrowserNetworkRequestsInput, PageLogRing, type PageRequestEntry } from "./page-logs.js";

type Denial = { url: string; resourceType?: string; tunnel?: true };
const captured: { onDenied?: (denial: Denial) => void } = {};

vi.mock("./origin-policy-proxy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./origin-policy-proxy.js")>();
  return {
    ...actual,
    startBrowserOriginPolicyProxy: async (options: { onDenied: (denial: Denial) => void }) => {
      captured.onDenied ??= options.onDenied;
      return { server: "http://127.0.0.1:1", close: async () => undefined };
    },
  };
});

const { createOmegaPlaywrightBrowserToolsProvider } = await import("./index.js");

/** Every URL here is made up. */
const context = { providerId: "p", url: "https://logs.test/" };
const entry = (url: string, extra: Partial<PageRequestEntry> = {}): PageRequestEntry => ({
  method: "GET", url, origin: new URL(url).origin, resourceType: "fetch", refusedAtRequest: false, ...extra,
});

type Internals = {
  startOriginPolicyProxy(policy: undefined, sessionId: string | undefined): Promise<unknown>;
  entryRefused(entry: PageRequestEntry): boolean;
  urlRefusedByNote(url: string): boolean;
  pageLogRawUrls: WeakMap<PageRequestEntry, string>;
};

describe("round 4: the egress proxy's denial is noted without a policy", () => {
  it("a non-tunnel denial is noted for the network log, a tunnel denial is not", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, refusePrivateAddresses: true }) as unknown as Internals;
    await provider.startOriginPolicyProxy(undefined, undefined);
    expect(captured.onDenied).toBeDefined();
    captured.onDenied!({ url: "http://10.0.0.1/secret/path?key=made-up", resourceType: "fetch" });
    captured.onDenied!({ url: "https://tunnel.test:443", tunnel: true });

    // The note set itself: the HTTP URL is noted (with or without a fragment), the tunnel's URL is not.
    expect(provider.urlRefusedByNote("http://10.0.0.1/secret/path?key=made-up")).toBe(true);
    expect(provider.urlRefusedByNote("http://10.0.0.1/secret/path?key=made-up#frag")).toBe(true);
    expect(provider.urlRefusedByNote("http://10.0.0.1/secret/other")).toBe(false);
    expect(provider.urlRefusedByNote("https://tunnel.test:443")).toBe(false);
    expect(provider.urlRefusedByNote("https://tunnel.test/x")).toBe(false);

    // Read-time judgments: entries logged before the note was read back (as an unsettled and as a settled request) are listed refused.
    const readBackUnsettled = entry("http://10.0.0.1/secret/path", { refusedAtRequest: false });
    provider.pageLogRawUrls.set(readBackUnsettled, "http://10.0.0.1/secret/path?key=made-up");
    const readBackSettled = entry("http://10.0.0.1/secret/path", { settled: true, httpStatus: 451 });
    provider.pageLogRawUrls.set(readBackSettled, "http://10.0.0.1/secret/path?key=made-up");
    const tunnel = entry("https://tunnel.test/x");
    provider.pageLogRawUrls.set(tunnel, "https://tunnel.test/x");
    expect(provider.entryRefused(readBackUnsettled)).toBe(true);
    expect(provider.entryRefused(readBackSettled)).toBe(true);
    expect(provider.entryRefused(tunnel)).toBe(false);

    const ring = new PageLogRing<PageRequestEntry>(10);
    ring.push(readBackUnsettled);
    ring.push(readBackSettled);
    const result = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({}), context, (value) => provider.entryRefused(value));
    expect(result.requests.map((request) => request.refused)).toEqual([true, true]);
    expect(result.requests.map((request) => request.url)).toEqual(["http://10.0.0.1", "http://10.0.0.1"]);
    expect(JSON.stringify(result)).not.toContain("secret/path");
  });
});
