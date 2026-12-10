import { describe, expect, it } from "vitest";

import { createBrowserToolsForProvider, createOmegaPlaywrightBrowserToolsProvider } from "./index.js";
import {
  buildBrowserNetworkRequestsResult,
  normalizeBrowserNetworkRequestsInput,
  PageLogRing,
  redactPageLogConsoleText,
  type PageRequestEntry,
} from "./page-logs.js";

/** Every credential-looking value here is made up. */
const context = { providerId: "p", url: "https://logs.test/" };

const entry = (n: number, extra: Partial<PageRequestEntry> = {}): PageRequestEntry => ({
  method: "GET",
  url: `https://logs.test/r/${n}`,
  origin: "https://logs.test",
  resourceType: "fetch",
  refusedAtRequest: false,
  settled: true,
  httpStatus: 200,
  ...extra,
});

describe("round 3: a quoted Authorization member keeps no credential", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["JSON Authorization Basic", "{\"Authorization\":\"Basic made-up\"}", "made-up"],
    ["single-quoted authorization Token", "{'authorization': 'Token made-up'}", "made-up"],
    ["JSON Proxy-Authorization Basic", "{\"Proxy-Authorization\":\"Basic made-up\"}", "made-up"],
    ["bare Basic after another key", "{\"accept\":\"json\"} Basic bWFkZS11cA==", "bWFkZS11cA"],
    ["bare Basic after text", "sent header Basic bWFkZS11cA== today", "bWFkZS11cA"],
    ["Authorization header, closing quote before the colon", "request \"Authorization\": Bearer made-up-z done", "made-up-z"],
    ["Authorization member inside a longer object", "{\"a\":1,\"authorization\":\"Token made-up-y\",\"b\":2}", "made-up-y"],
  ];
  for (const [name, input, secret] of cases) {
    it(`redacts ${name}`, () => {
      expect(redactPageLogConsoleText(input)).not.toContain(secret);
    });
  }
  it("redacts stringified JSON with escaped quotes and keys split by zero-width characters", () => {
    expect(redactPageLogConsoleText('{\\"Authorization\\":\\"MADEUP9\\"}')).not.toContain("MADEUP9");
    expect(redactPageLogConsoleText('{\\"password\\":\\"MADEUP9\\"}')).not.toContain("MADEUP9");
    expect(redactPageLogConsoleText("Auth\u200borization: MADEUP9")).not.toContain("MADEUP9");
    expect(redactPageLogConsoleText("pass\u200bword=MADEUP9")).not.toContain("MADEUP9");
  });
  it("leaves plain text alone", () => {
    expect(redactPageLogConsoleText("hello world")).toBe("hello world");
  });
});

describe("round 3: an unsettled, unrefused request shows its origin only", () => {
  it("lists the origin until the request has a response or has settled, then the path (a settled request that failed shows its path)", () => {
    const ring = new PageLogRing<PageRequestEntry>(500);
    ring.push(entry(1, { settled: undefined, httpStatus: undefined }));
    ring.push(entry(2, { settled: undefined }));
    ring.push(entry(3, { httpStatus: undefined, failure: "ERR_FAILED" }));
    ring.push(entry(4));
    const result = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({}), context, () => false);
    expect(result.requests.map((r) => r.url)).toEqual(["https://logs.test", "https://logs.test/r/2", "https://logs.test/r/3", "https://logs.test/r/4"]);
  });
});

describe("round 3: failedOnly cursor with a truncated read", () => {
  it("an in-flight request followed by more failures than one read returns still lets two reads make progress", () => {
    const ring = new PageLogRing<PageRequestEntry>(500);
    ring.push(entry(1, { settled: undefined, httpStatus: undefined }));
    for (let n = 2; n <= 202; n += 1) ring.push(entry(n, { failure: "ERR_FAILED" }));
    const first = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({ failedOnly: true, maxRequests: 200 }), context, () => false);
    expect(first.truncated).toBe(true);
    expect(first.returned).toBe(200);
    expect(first.lastSequence).toBe(first.requests[first.requests.length - 1]!.sequence);
    const second = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({ failedOnly: true, maxRequests: 200, sinceSequence: first.lastSequence }), context, () => false);
    expect(second.requests.map((r) => r.sequence)).toEqual([202]);
    expect(second.lastSequence).toBeGreaterThan(first.lastSequence);
  });

  it("an in-flight request of another resource type does not hold the cursor", () => {
    const ring = new PageLogRing<PageRequestEntry>(500);
    ring.push(entry(1, { resourceType: "image", settled: undefined, httpStatus: undefined }));
    ring.push(entry(2, { failure: "ERR_FAILED" }));
    const result = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({ failedOnly: true, resourceTypes: ["fetch"] }), context, () => false);
    expect(result.lastSequence).toBe(2);
  });

  it("an in-flight request of a listed type still holds the cursor below it", () => {
    const ring = new PageLogRing<PageRequestEntry>(500);
    ring.push(entry(1, { failure: "ERR_FAILED" }));
    ring.push(entry(2, { settled: undefined, httpStatus: undefined }));
    ring.push(entry(3, { failure: "ERR_FAILED" }));
    const result = buildBrowserNetworkRequestsResult(ring, normalizeBrowserNetworkRequestsInput({ failedOnly: true, resourceTypes: ["fetch"] }), context, () => false);
    expect(result.lastSequence).toBe(1);
  });
});

type ToolLike = { name: string; execute(input: unknown, context: unknown): Promise<unknown> };

describe("round 3: the incomplete-scan finding is per result", () => {
  const stub = async () => ({}) as never;
  // The id is keyed per provider, so the results of one provider are compared: one source whose result is replaced between reads.
  let current = "";
  const source = {
    open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub,
    consoleMessages: async () => ({ url: "https://logs.test/", text: current, tail: "tail" }),
  };
  const tool = (createBrowserToolsForProvider(source as never, {} as never) as ToolLike[]).find((t) => t.name === "browser_console_messages")!;
  const toolFor = (text: string) => { current = text; return tool; };
  const previews = async (text: string): Promise<string[]> => {
    const result = (await toolFor(text).execute({}, {})) as { contentFlags?: { detector: string; preview: string }[] };
    return (result.contentFlags ?? []).filter((flag) => flag.detector === "content.screen-incomplete").map((flag) => flag.preview);
  };
  it("two different oversize results carry different previews, and the same result the same one", async () => {
    const a = await previews("a".repeat(2_100_000));
    const b = await previews("a".repeat(2_300_000));
    const again = await previews("a".repeat(2_100_000));
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]).not.toBe(b[0]);
    expect(again).toEqual(a);
  });
});

describe("round 3: a refusal is judged by the origin policy at read time, with the fragment stripped", () => {
  const providerWith = (options: Record<string, unknown>) => createOmegaPlaywrightBrowserToolsProvider({ screenshot: false, ...options } as never) as unknown as {
    entryRefused(entry: PageRequestEntry): boolean;
    noteRefusedUrl(url: string): void;
    pageLogRawUrls: WeakMap<PageRequestEntry, string>;
  };
  it("a request to a denied origin is refused with no refusal note", () => {
    const provider = providerWith({ allowedOrigins: ["https://allowed.test"] });
    const hop = entry(1, { url: "https://denied.test/hop/path", origin: "https://denied.test" });
    provider.pageLogRawUrls.set(hop, "https://denied.test/hop/path?key=made-up");
    expect(provider.entryRefused(hop)).toBe(true);
    const fine = entry(2, { url: "https://allowed.test/ok", origin: "https://allowed.test" });
    provider.pageLogRawUrls.set(fine, "https://allowed.test/ok");
    expect(provider.entryRefused(fine)).toBe(false);
  });
  it("a refused URL noted with a fragment matches a lookup without it, and the reverse", () => {
    const provider = providerWith({});
    provider.noteRefusedUrl("https://x.test/denied?q=1#frag");
    const plain = entry(1, { url: "https://x.test/denied?q=1" });
    provider.pageLogRawUrls.set(plain, "https://x.test/denied?q=1");
    expect(provider.entryRefused(plain)).toBe(true);
    const withFragment = entry(2, { url: "https://x.test/denied?q=1" });
    provider.pageLogRawUrls.set(withFragment, "https://x.test/denied?q=1#other");
    expect(provider.entryRefused(withFragment)).toBe(true);
  });
});

describe("round 3: the take-over fence", () => {
  type Internals = {
    context: { emit(event: string, payload: unknown): boolean } | undefined;
    pageLogs: WeakMap<object, { console: { dropped: number; size: number } }>;
    pageLogFence: number;
    wirePageLogs(context: unknown): void;
    refusedUrls: Set<string>;
    bindSession(id: string): void;
  };
  it("a rebind raises the fence and keeps the refusal notes", () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ screenshot: false }) as unknown as Internals;
    (provider as unknown as { noteRefusedUrl(url: string): void }).noteRefusedUrl("https://x.test/denied");
    provider.bindSession("session-a");
    provider.bindSession("session-b");
    expect(provider.pageLogFence).toBeGreaterThan(0);
    expect(provider.refusedUrls.has("https://x.test/denied")).toBe(true);
  });
});
