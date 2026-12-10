/**
 * P-14 audit-completeness for the core foraging tools (`web_search` / `web_fetch`).
 *
 * A privileged tool that declares NO `annotations.permissions` is treated as NON-privileged by the P-14
 * syscall chokepoint (`requirements.length === 0` → allowed UNRECORDED), so its network egress bypasses the
 * tamper-evident ledger. Both foraging tools reach the network — they MUST declare a `network` capability or
 * they are a silent hole in the verifiability moat. These tests pin that contract.
 */

import { describe, expect, it } from "vitest";

import { createWebFetchTool, createWebSearchTool, type WebFetchPort, type WebSearchPort } from "./web-research.js";

const STUB_SEARCH_PORT: WebSearchPort = {
  id: "stub:search",
  async search() {
    return [];
  }
};

const STUB_FETCH_PORT: WebFetchPort = {
  id: "stub:fetch",
  async fetchPage(url) {
    return { url, title: "", text: "", truncated: false };
  }
};

describe("web-research — P-14 audit completeness (foraging tools declare capabilities)", () => {
  it("web_search declares a network capability so the syscall table RECORDS its egress", () => {
    const tool = createWebSearchTool(STUB_SEARCH_PORT);
    const perms = tool.annotations?.permissions ?? [];
    expect(perms.length).toBeGreaterThan(0);
    expect(perms.some((p) => p.surface === "network" && p.grants.includes("network"))).toBe(true);
  });

  it("web_fetch declares a network capability so the syscall table RECORDS its egress", () => {
    const tool = createWebFetchTool(STUB_FETCH_PORT);
    const perms = tool.annotations?.permissions ?? [];
    expect(perms.length).toBeGreaterThan(0);
    expect(perms.some((p) => p.surface === "network" && p.grants.includes("network"))).toBe(true);
    expect(perms.some((p) => p.surface === "filesystem" && p.grants.includes("write"))).toBe(true);
  });
});
