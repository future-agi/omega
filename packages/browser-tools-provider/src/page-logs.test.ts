import { describe, expect, it } from "vitest";

import { createBrowserToolsForProvider, createBrowserToolSchemaTemplates } from "./index.js";
import {
  buildBrowserNetworkRequestsResult,
  normalizeBrowserConsoleMessagesInput,
  normalizeBrowserNetworkRequestsInput,
  PageLogRing,
  type PageRequestEntry,
} from "./page-logs.js";

const stub = async () => ({}) as never;
const bareSource = { open: stub, click: stub, type: stub, snapshot: stub, scroll: stub, pressKey: stub, hover: stub, selectOption: stub, waitFor: stub, navigate: stub };

const entry = (n: number): PageRequestEntry => ({
  method: "GET",
  url: `https://logs.test/r/${n}`,
  origin: "https://logs.test",
  resourceType: "fetch",
  refusedAtRequest: false,
  settled: true,
});

describe("page logs", () => {
  it("the ring buffer keeps the newest 500 requests", () => {
    const ring = new PageLogRing<PageRequestEntry>(500);
    for (let n = 1; n <= 620; n += 1) ring.push(entry(n));
    expect(ring.size).toBe(500);
    expect(ring.dropped).toBe(120);
    const result = buildBrowserNetworkRequestsResult(
      ring,
      normalizeBrowserNetworkRequestsInput({ maxRequests: 200 }),
      { providerId: "p", url: "https://logs.test/" },
      () => false,
    );
    expect(result.requests).toHaveLength(200);
    expect(result.requests[0]!.url).toBe("https://logs.test/r/121");
    expect(result).toMatchObject({ dropped: 120, truncated: true, lastSequence: 320 });
    const rest = buildBrowserNetworkRequestsResult(
      ring,
      normalizeBrowserNetworkRequestsInput({ sinceSequence: 600, maxRequests: 200 }),
      { providerId: "p", url: "https://logs.test/" },
      () => false,
    );
    expect(rest.requests.map((r) => r.sequence)).toEqual(Array.from({ length: 20 }, (_, i) => 601 + i));
    expect(rest).toMatchObject({ truncated: false, lastSequence: 620 });
  });

  it("maxMessages 0 or 201 and level 'info' throw", () => {
    expect(() => normalizeBrowserConsoleMessagesInput({ maxMessages: 0 })).toThrow(/maxMessages/);
    expect(() => normalizeBrowserConsoleMessagesInput({ maxMessages: 201 })).toThrow(/maxMessages/);
    expect(() => normalizeBrowserConsoleMessagesInput({ level: "info" as never })).toThrow(/level/);
    expect(() => normalizeBrowserConsoleMessagesInput({ sinceSequence: -1 })).toThrow(/sinceSequence/);
    expect(() => normalizeBrowserNetworkRequestsInput({ maxRequests: 201 })).toThrow(/maxRequests/);
    expect(() => normalizeBrowserNetworkRequestsInput({ resourceTypes: [] })).toThrow(/resourceTypes/);
    expect(() => normalizeBrowserNetworkRequestsInput({ resourceTypes: Array.from({ length: 9 }, () => "fetch") })).toThrow(/resourceTypes/);
    expect(normalizeBrowserConsoleMessagesInput({})).toEqual({ level: "all", sinceSequence: 0, maxMessages: 50 });
    expect(normalizeBrowserNetworkRequestsInput({})).toEqual({ failedOnly: false, resourceTypes: [], sinceSequence: 0, maxRequests: 100 });
  });

  it("a source without consoleMessages or networkRequests does not get that tool", () => {
    const names = (source: object) => createBrowserToolsForProvider(source as never).map((tool) => tool.name);
    expect(names(bareSource)).not.toContain("browser_console_messages");
    expect(names(bareSource)).not.toContain("browser_network_requests");
    expect(names({ ...bareSource, consoleMessages: stub })).toContain("browser_console_messages");
    expect(names({ ...bareSource, consoleMessages: stub })).not.toContain("browser_network_requests");
    expect(names({ ...bareSource, networkRequests: stub })).toContain("browser_network_requests");
    expect(names({ ...bareSource, networkRequests: stub })).not.toContain("browser_console_messages");
  });

  it("createBrowserToolSchemaTemplates lists both names", () => {
    const names = createBrowserToolSchemaTemplates().map((tool) => tool.name);
    expect(names).toContain("browser_console_messages");
    expect(names).toContain("browser_network_requests");
    expect(names.indexOf("browser_console_messages")).toBe(names.indexOf("browser_links") + 1);
    expect(names.indexOf("browser_network_requests")).toBe(names.indexOf("browser_links") + 2);
  });
});
