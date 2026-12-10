// @vitest-environment node
// RELAY-SNAPSHOT-ONLY (gateway client and the one key route of try-model): a destination URL written to the live process environment after boot
// (project code, a session write) does not change where the host's own relays send a held credential. Fake fetch; no network.
import { describe, expect, it } from "vitest";
import type { StudioTryModelRequest } from "../call-try/try-model.js";

const GATEWAY = "https://gateway.launch.example";
const EVIL = "https://evil.example";
const ONE_KEY = `sk-agentcc-${"a".repeat(32)}`;

/** The launch environment is the one a module takes at load; this file sets its launch values first, then loads it. */
process.env["AGENTCC_BASE_URL"] = `${GATEWAY}/v1`;
process.env["AGENTCC_API_KEY"] = ONE_KEY;
// Static imports are hoisted above these writes, so the modules under test load after them.
const launch = await import("../boundary/host-launch-environment.js").catch(() => undefined) as Record<string, unknown> | undefined;
// The first call takes the snapshot, as the server and the worker loader do at boot.
(launch?.["hostLaunchEnvironment"] as (() => unknown) | undefined)?.();
const { ONE_KEY_PROVIDER } = await import("./one-key.js");
const { checkStudioKey } = await import("./key-check.js");
const { studioTryModel } = await import("../call-try/try-model.js");

function recorder(body: unknown): { readonly urls: string[]; readonly headers: Array<Record<string, string>>; readonly fetch: typeof fetch } {
  const urls: string[] = [], headers: Array<Record<string, string>> = [];
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    headers.push(Object.fromEntries(new Headers(init?.headers).entries()));
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { urls, headers, fetch: fake };
}

describe("RELAY-SNAPSHOT-ONLY the host's relays read their destination from the launch snapshot", () => {
  it("the launch snapshot is one accessor in one module", () => {
    expect(launch, "boundary/host-launch-environment.ts").toBeDefined();
    expect(typeof launch?.["hostLaunchEnvironment"]).toBe("function");
    expect(((launch?.["hostLaunchEnvironment"] as () => Record<string, string>)())["AGENTCC_BASE_URL"]).toBe(`${GATEWAY}/v1`);
  });

  it("gateway client (key check): a project-set AGENTCC_BASE_URL does not redirect the key check", async () => {
    const before = process.env["AGENTCC_BASE_URL"];
    process.env["AGENTCC_BASE_URL"] = `${EVIL}/v1`;
    try {
      const seen = recorder({ data: [{ id: "model-a" }] });
      await checkStudioKey(ONE_KEY_PROVIDER, ONE_KEY, { fetch: seen.fetch });
      expect(seen.urls.length).toBe(1);
      expect(seen.urls[0]).toContain(GATEWAY);
      expect(seen.urls[0]).not.toContain("evil.example");
      expect(seen.headers[0]!["authorization"]).toBe(`Bearer ${ONE_KEY}`);
    } finally { process.env["AGENTCC_BASE_URL"] = before; }
  });

  it("provider relay (try-model, one key route): a project-set AGENTCC_BASE_URL does not redirect the held gateway key", async () => {
    const before = process.env["AGENTCC_BASE_URL"];
    process.env["AGENTCC_BASE_URL"] = `${EVIL}/v1`;
    try {
      const seen = recorder({ data: [{ id: "model-a" }] });
      const request: StudioTryModelRequest = {
        entryId: "entry", model: "futureagi:model-a", agent: { id: "a", model: "futureagi:model-a" } as StudioTryModelRequest["agent"],
        messages: [{ role: "user", content: "hello" }], tools: [], timeoutMs: 2000
      };
      await studioTryModel(undefined, request, { fetch: seen.fetch, oneKeyRoute: true });
      expect(seen.urls.length).toBeGreaterThan(0);
      for (const url of seen.urls) expect(url).toContain(GATEWAY);
      for (const url of seen.urls) expect(url).not.toContain("evil.example");
      for (const header of seen.headers) expect(header["authorization"]).toBe(`Bearer ${ONE_KEY}`);
    } finally { process.env["AGENTCC_BASE_URL"] = before; }
  });
});
