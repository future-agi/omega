import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openBrowserViewer, viewerTokenOpens, type BrowserViewer } from "./viewer-bridge.js";
import { get, type Reply } from "./viewer.test-support.js";

// Every digest and constant-time compare the viewer makes goes through these spies, so a test can count the work one request costs.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, createHash: vi.fn(actual.createHash), timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

/**
 * The `/v/` path does the same secret work for every address, live token or not: one constant-time compare of two sha256 digests. A used,
 * an unissued, an empty, a wrong and an expired token, and a token after `close()`, each cost exactly that, and each gets the same 404 body.
 */
const open: BrowserViewer[] = [];
afterEach(async () => {
  for (const viewer of open.splice(0)) await viewer.close();
});
beforeEach(() => {
  vi.mocked(crypto.createHash).mockClear();
  vi.mocked(crypto.timingSafeEqual).mockClear();
});

async function viewer(options: { tokenTtlMs?: number } = {}): Promise<BrowserViewer> {
  const made = await openBrowserViewer({ password: "Abcd2345", ...options, spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }) });
  open.push(made);
  return made;
}

/** The secret work one call cost: sha256 digests made and constant-time compares run. */
async function work<T>(run: () => Promise<T>): Promise<{ result: T; sha256: number; compares: number }> {
  vi.mocked(crypto.createHash).mockClear();
  vi.mocked(crypto.timingSafeEqual).mockClear();
  const result = await run();
  return {
    result,
    sha256: vi.mocked(crypto.createHash).mock.calls.filter(([algorithm]) => algorithm === "sha256").length,
    compares: vi.mocked(crypto.timingSafeEqual).mock.calls.length
  };
}

describe("the viewer address costs the same secret work whether or not a token is live", () => {
  it("the first use of the live token runs one compare and opens the page", async () => {
    const made = await viewer();
    const first = await work(() => get(made.url));
    expect(first.result.status).toBe(200);
    expect({ sha256: first.sha256, compares: first.compares }).toEqual({ sha256: 2, compares: 1 });
  });

  it("a used, an unissued, an empty, a wrong and an expired token each run exactly one compare and get the same 404 body", async () => {
    const made = await viewer();
    const base = `http://127.0.0.1:${made.port}`;
    const live = await viewer();
    const short = await viewer({ tokenTtlMs: 1 });
    await get(made.url);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cases: Array<[string, () => Promise<Reply>]> = [
      ["used", () => get(made.url)],
      ["unissued", () => get(`${base}/v/${"A".repeat(32)}`)],
      ["empty", () => get(`${base}/v/`)],
      ["wrong while a token is live", () => get(`${live.url}x`)],
      ["empty while a token is live", () => get(`http://127.0.0.1:${live.port}/v/`)],
      ["expired", () => get(short.url)]
    ];
    const bodies = new Set<string>();
    for (const [name, run] of cases) {
      const measured = await work(run);
      expect({ name, status: measured.result.status, sha256: measured.sha256, compares: measured.compares }).toEqual({ name, status: 404, sha256: 2, compares: 1 });
      bodies.add(measured.result.body);
    }
    expect(bodies.size).toBe(1);
    // The live token was not spent by the wrong and the empty attempts.
    expect((await get(live.url)).status).toBe(200);
  });

  // After close() the listener is gone, so no request reaches the check; this is the state close(), a use and an expiry all leave (no live
  // token), checked directly for the spent token, the empty token and a stranger's token.
  it("with no live token, as after close(), the spent token, the empty token and a stranger's token run the same one compare and open nothing", async () => {
    const made = await viewer();
    const token = made.url.split("/v/")[1]!;
    await made.close();
    for (const presented of [token, "", "A".repeat(32)]) {
      const measured = await work(async () => viewerTokenOpens(undefined, presented));
      expect({ presented, opens: measured.result, sha256: measured.sha256, compares: measured.compares }).toEqual({ presented, opens: false, sha256: 2, compares: 1 });
    }
  });

  it("the check opens only for the live token, never for an empty one", async () => {
    expect(viewerTokenOpens("live-token", "live-token")).toBe(true);
    expect(viewerTokenOpens("live-token", "live-tokem")).toBe(false);
    expect(viewerTokenOpens("live-token", "")).toBe(false);
    expect(viewerTokenOpens("", "")).toBe(false);
    expect(viewerTokenOpens(undefined, "")).toBe(false);
  });
});
