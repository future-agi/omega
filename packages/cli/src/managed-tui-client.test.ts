// The managed terminal UI builds its HTTP client with a dynamic import and a cast
// (`createManagedTuiSdkClient` in chat/tui/entry.tsx), so neither tsc nor the bundler notices when the
// module it imports stops exporting `OmegaClient`, and `createManagedTuiClientForHealthyEndpoint`
// swallows the resulting TypeError and falls back to the local controller. This test constructs the
// real client through that function, with no fakes between the TUI and the package it loads, and
// drives one call over a stubbed global fetch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagedTuiClientForHealthyEndpoint, createManagedTuiSdkClient } from "./chat/tui/entry.js";

const BASE_URL = "http://127.0.0.1:8787";
const BEARER = "managed-tui-test-bearer";

/** Every method `ManagedTuiClient` (chat/tui/managed-controller.ts) requires of the client. */
const RUN_METHODS = ["create", "get", "list", "steer", "controlStatus", "cancel", "pause", "resume", "stop", "taskTree", "evidence", "streamEvents"] as const;

interface SeenRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
}

function stubFetch(seen: SeenRequest[]): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    seen.push({ url: request.url, method: request.method, authorization: request.headers.get("authorization") });
    const { pathname } = new URL(request.url);
    if (pathname === "/healthz") return new Response("ok", { status: 200 });
    if (pathname === "/workspace/conversations") {
      return new Response(JSON.stringify({ conversations: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ message: `unexpected ${pathname}` }), { status: 404, headers: { "content-type": "application/json" } });
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("managed TUI client wiring", () => {
  it("constructs the real client from the package the TUI imports, with every method the TUI calls", async () => {
    stubFetch([]);
    const client = await createManagedTuiSdkClient({ baseUrl: BASE_URL }, BEARER);
    expect(client.constructor.name).toBe("OmegaClient");
    for (const method of RUN_METHODS) expect(typeof client.runs[method], `runs.${method}`).toBe("function");
    expect(typeof client.workspaceAdmin.resolveApproval, "workspaceAdmin.resolveApproval").toBe("function");
    expect(client.apiBaseUrl?.()).toBe(BASE_URL);
  });

  it("sends the explicit bearer to the configured endpoint", async () => {
    const seen: SeenRequest[] = [];
    stubFetch(seen);
    const client = await createManagedTuiSdkClient({ baseUrl: BASE_URL }, BEARER);
    await expect(client.runs.list()).resolves.toEqual({ conversations: [] });
    expect(seen).toEqual([{ url: `${BASE_URL}/workspace/conversations`, method: "GET", authorization: `Bearer ${BEARER}` }]);
  });

  it("returns the real client through the health gate the TUI uses, not undefined", async () => {
    const seen: SeenRequest[] = [];
    stubFetch(seen);
    const client = await createManagedTuiClientForHealthyEndpoint({ baseUrl: BASE_URL }, BEARER);
    expect(client?.constructor.name).toBe("OmegaClient");
    expect(seen.map((request) => new URL(request.url).pathname)).toEqual(["/healthz"]);
    // The probe carries no credentials: the bearer is sent only by the client it gates.
    expect(seen[0]?.authorization).toBeNull();
  });
});
