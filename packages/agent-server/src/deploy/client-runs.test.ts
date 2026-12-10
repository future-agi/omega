import { describe, expect, it } from "vitest";
import { DeploymentClient, DeploymentClientError } from "./client.js";

// DeploymentClient.runs: GET {base}/workspace/deployments/{id}/runs (listWorkspaceDeploymentRuns), one cursor page per
// call: limit 1..200 (server default 50), an opaque cursor of at most 512 characters. Deterministic fixtures only: a
// fake fetch. No network.
const BASE = "https://cp.example/omega";
const TOKEN = "test-token-for-the-control-plane";
const ID = "dep-0123456789abcdef";

interface Call { readonly url: string; readonly init: RequestInit }

function recorder(answer: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return answer(url, init); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: TOKEN, fetch }) };
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });
}

async function failure(promise: Promise<unknown>): Promise<DeploymentClientError> {
  const caught = await promise.then(() => undefined, (error: unknown) => error);
  expect(caught).toBeInstanceOf(DeploymentClientError);
  return caught as DeploymentClientError;
}

// Called through a cast so this file loads before the method exists (each test then fails by name).
type Runs = { runs(id: string, options?: Record<string, unknown>): Promise<unknown> };
const runs = (client: DeploymentClient, options?: Record<string, unknown>, id = ID) =>
  Promise.resolve().then(() => (client as unknown as Runs).runs(id, options));

function run(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId: "run_0002", threadId: "thread_a", replica: 0, status: "succeeded",
    createdAt: "2026-11-18T10:04:00Z", updatedAt: "2026-11-18T10:05:30.250Z", ...overrides
  };
}

function runsPage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", request_id: `req_${"0".repeat(32)}`,
    receipt: { auditEntryId: "audit-1", recordedAt: "2026-11-18T11:00:00Z" },
    runs: [run(), run({ runId: "run_0001", threadId: null, replica: 1, status: "failed", createdAt: "2026-11-18T09:00:00Z", updatedAt: "2026-11-18T09:01:00Z" })],
    nextCursor: "opaque+cursor/with=chars",
    ...overrides
  };
}

describe("DeploymentClient.runs", () => {
  it("sends one authenticated GET to the runs route, with no query, body or Idempotency-Key when no option is given", async () => {
    const { calls, client } = recorder(() => json(runsPage()));
    await runs(client);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${BASE}/workspace/deployments/${ID}/runs`);
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.body).toBeUndefined();
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(headers.get("idempotency-key")).toBeNull();
  });

  it("sends limit and the opaque cursor untouched as query parameters", async () => {
    const cursor = "eyJ1IjoiMjAyNi0xMS0xOCJ9+/=%20 x";
    const { calls, client } = recorder(() => json(runsPage()));
    await runs(client, { limit: 200, cursor });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe(`/omega/workspace/deployments/${ID}/runs`);
    expect(url.searchParams.get("limit")).toBe("200");
    expect(url.searchParams.get("cursor")).toBe(cursor);
    expect([...url.searchParams.keys()].sort()).toEqual(["cursor", "limit"]);
  });

  it("returns the typed page, newest first as sent, keeping only the contract's run fields", async () => {
    const page = runsPage({ unknownTopLevel: "ignored" });
    (page.runs as Record<string, unknown>[])[0]!.futureField = { nested: true };
    const { client } = recorder(() => json(page));
    const result = await runs(client) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["nextCursor", "runs", "schemaVersion"]);
    expect(result.schemaVersion).toBe("omega-workspace-deployments/v1");
    expect(result.nextCursor).toBe("opaque+cursor/with=chars");
    const listed = result.runs as Record<string, unknown>[];
    expect(listed.map((item) => item.runId)).toEqual(["run_0002", "run_0001"]);
    expect(listed[0]).toEqual(run());
    expect(Object.hasOwn(listed[0]!, "futureField")).toBe(false);
    expect(listed[1]).toMatchObject({ threadId: null, replica: 1, status: "failed" });
  });

  it("accepts an empty last page, every contract status and the longest contract strings", async () => {
    const statuses = ["succeeded", "failed", "cancelled", "interrupted"];
    const { client } = recorder(() => json(runsPage({ runs: statuses.map((status, index) => run({ runId: `${"r".repeat(127)}${index}`, threadId: "t".repeat(128), status })), nextCursor: "c".repeat(512) })));
    const result = await runs(client) as { runs: { status: string }[]; nextCursor: string };
    expect(result.runs.map((item) => item.status)).toEqual(statuses);
    expect(result.nextCursor).toHaveLength(512);
    const empty = recorder(() => json({ schemaVersion: "omega-workspace-deployments/v1", runs: [], nextCursor: null }));
    expect(await runs(empty.client)).toEqual({ schemaVersion: "omega-workspace-deployments/v1", runs: [], nextCursor: null });
    // The contract's nextCursor has no minLength; an empty one could never be sent back, so it is the last page.
    const blank = recorder(() => json({ schemaVersion: "omega-workspace-deployments/v1", runs: [], nextCursor: "" }));
    expect(await runs(blank.client)).toEqual({ schemaVersion: "omega-workspace-deployments/v1", runs: [], nextCursor: null });
  });

  const broken: readonly [string, () => unknown][] = [
    ["not an object", () => [1, 2]],
    ["another schema version", () => runsPage({ schemaVersion: "omega-workspace-deployments/v2" })],
    ["a missing runs list", () => { const page = runsPage(); delete page.runs; return page; }],
    ["runs that are not a list", () => runsPage({ runs: {} })],
    ["more than 200 runs", () => runsPage({ runs: Array.from({ length: 201 }, (_, index) => run({ runId: `run_${index}` })) })],
    ["a missing nextCursor", () => { const page = runsPage(); delete page.nextCursor; return page; }],
    ["a nextCursor that is a number", () => runsPage({ nextCursor: 7 })],
    ["a nextCursor over 512 characters", () => runsPage({ nextCursor: "c".repeat(513) })],
    ["a run that is not an object", () => runsPage({ runs: ["run_0001"] })],
    ["a run without runId", () => { const item = run(); delete item.runId; return runsPage({ runs: [item] }); }],
    ["a run without the nullable threadId", () => { const item = run(); delete item.threadId; return runsPage({ runs: [item] }); }],
    ["a runId over 128 characters", () => runsPage({ runs: [run({ runId: "r".repeat(129) })] })],
    ["a threadId over 128 characters", () => runsPage({ runs: [run({ threadId: "t".repeat(129) })] })],
    ["a numeric runId", () => runsPage({ runs: [run({ runId: 12 })] })],
    ["a negative replica", () => runsPage({ runs: [run({ replica: -1 })] })],
    ["a fractional replica", () => runsPage({ runs: [run({ replica: 1.5 })] })],
    ["a status outside the contract (running is never indexed)", () => runsPage({ runs: [run({ status: "running" })] })],
    ["a bad createdAt", () => runsPage({ runs: [run({ createdAt: "yesterday" })] })],
    ["a missing updatedAt", () => { const item = run(); delete item.updatedAt; return runsPage({ runs: [item] }); }],
    ["a malformed request_id", () => runsPage({ request_id: "req_nothex" })],
    ["a receipt that is not an object", () => runsPage({ receipt: "audit-1" })]
  ];
  it.each(broken.map(([label, body]) => ({ label, body })))("refuses $label as an invalid response", async ({ body }) => {
    const { calls, client } = recorder(() => json(body()));
    const error = await failure(runs(client));
    expect(error.code).toBe("invalid_response");
    expect(error.message).toContain("invalid");
    expect(calls).toHaveLength(1);
  });

  it("refuses a page longer than the limit it asked for", async () => {
    const { client } = recorder(() => json(runsPage()));
    const error = await failure(runs(client, { limit: 1 }));
    expect(error.code).toBe("invalid_response");
  });

  const bounds: readonly [string, Record<string, unknown>][] = [
    ["limit 0", { limit: 0 }], ["limit 201", { limit: 201 }], ["limit 1.5", { limit: 1.5 }], ["limit as text", { limit: "5" }],
    ["an empty cursor", { cursor: "" }], ["a cursor over 512 characters", { cursor: "c".repeat(513) }], ["a numeric cursor", { cursor: 5 }]
  ];
  it.each(bounds.map(([label, options]) => ({ label, options })))("refuses $label before any request", async ({ options }) => {
    const { calls, client } = recorder(() => json(runsPage()));
    const error = await failure(runs(client, options));
    expect(error.code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  it("refuses an id that is not one safe path segment before any request", async () => {
    const { calls, client } = recorder(() => json(runsPage()));
    const error = await failure(runs(client, {}, "../other"));
    expect(error.code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  const refusals: readonly [number, string, string][] = [
    [400, "validation_error", "bad_request"], [401, "unauthorized", "unauthorized"], [403, "forbidden", "forbidden"],
    [404, "not_found", "not_found"], [409, "run_events_required", "conflict"], [429, "rate_limited", "rate_limited"],
    [503, "unavailable", "unavailable"], [500, "internal", "server_error"]
  ];
  it.each(refusals.map(([status, serverCode, code]) => ({ status, serverCode, code })))("maps HTTP $status ($serverCode) to $code, sent once", async ({ status, serverCode, code }) => {
    const { calls, client } = recorder(() => json({ error: { code: serverCode, message: "refused" } }, status, status === 429 ? { "retry-after": "7" } : {}));
    const error = await failure(runs(client, { limit: 10 }));
    expect(error.code).toBe(code);
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.serverCode).toBe(serverCode);
    expect(calls).toHaveLength(1);
    if (status === 429) expect(error.retryAfterSeconds).toBe(7);
  });

  it("says a run_events_required refusal means the control plane keeps no run index, not that the deployment is busy", async () => {
    const { client } = recorder(() => json({ error: { code: "run_events_required", message: "run events are off" } }, 409));
    const error = await failure(runs(client));
    expect(error.message).toContain("run_events_required");
    expect(error.message).toContain("no run index");
    expect(error.message).not.toContain("busy");
  });
});
