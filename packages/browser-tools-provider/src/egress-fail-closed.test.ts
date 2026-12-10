// The egress proxy of refusePrivateAddresses cannot start: the browser is not launched and nothing is navigated.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("./origin-policy-proxy.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./origin-policy-proxy.js")>();
  return { ...actual, startBrowserOriginPolicyProxy: vi.fn(async () => { throw new Error("listen EADDRINUSE"); }) };
});

import { runsOnBrowserEngine } from "../test/browser-engines.js";
import { createOmegaPlaywrightBrowserToolsProvider } from "./index.js";

let site: Server;
let origin = "";
const hits: string[] = [];

beforeAll(async () => {
  site = createServer((request, response) => { hits.push(request.url ?? "/"); response.end("reached"); });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

describe("refusePrivateAddresses fails closed", () => {
  it.runIf(runsOnBrowserEngine("chromium"))("an egress proxy that cannot start means no browser and no navigation", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, refusePrivateAddresses: true });
    try {
      await expect(provider.open({ url: `${origin}/` })).rejects.toThrow(/EADDRINUSE/u);
      await expect(provider.open({ url: `${origin}/again` })).rejects.toThrow(/EADDRINUSE/u);
      expect(hits).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);
});
