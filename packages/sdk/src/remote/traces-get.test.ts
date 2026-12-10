import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token-6b1f0c2d9e";

interface Node { readonly run: { readonly id: string; readonly status: string }; readonly parentId: string | null; readonly children: readonly Node[] }
interface Trace { readonly traceId: string; readonly roots: readonly Node[]; readonly nodes: readonly Node[]; walk(): Iterable<Node> }
// The method is new; this call type keeps the file compilable against a client that does not know it.
type Traces = { get(traceId: unknown, options?: { signal?: AbortSignal }): Promise<Trace> };
const traces = (client: unknown): Traces => (client as { traces: Traces }).traces;

const run = (id: string, startedAt: string, parentRunId?: string, extra: Record<string, unknown> = {}) => ({
  id, workflowId: "support", traceId: "trace-1", status: "succeeded", createdAt: startedAt, updatedAt: startedAt, startedAt, endedAt: startedAt,
  output: { answer: id }, supersteps: 1, steps: [], checkpoints: [], threadId: null, entryId: "support",
  ...(parentRunId === undefined ? {} : { lineage: { relation: "fork", parentRunId, rootRunId: "run-a" } }), ...extra
});
const item = (full: ReturnType<typeof run>) => ({ id: full.id, workflowId: full.workflowId, status: full.status, createdAt: full.createdAt, updatedAt: full.updatedAt, lastCheckpointId: null, threadId: null, entryId: "support" });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A server holding `runs`, answering the list by traceId (in pages of `pageSize`) and each run by id. */
function server(runs: ReturnType<typeof run>[], pageSize = 100) {
  const calls: Array<{ method: string; url: string; signal: AbortSignal | null | undefined; auth: string | null }> = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    const href = String(url), path = href.slice(BASE.length);
    if (init?.signal?.aborted) throw init.signal.reason;
    calls.push({ method: init?.method ?? "GET", url: href, signal: init?.signal, auth: new Headers(init?.headers).get("authorization") });
    if (path.startsWith("/studio/v1/runs?")) {
      const query = new URL(href).searchParams, wanted = query.get("traceId"), offset = Number(query.get("offset") ?? 0), limit = Number(query.get("limit") ?? 10);
      const matching = runs.filter(each => each.traceId === wanted).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const page = matching.slice(offset, offset + Math.min(limit, pageSize));
      const next = offset + page.length;
      return json(200, { runs: page.map(item), total: matching.length, nextOffset: next < matching.length ? next : null });
    }
    const found = runs.find(each => path === `/studio/v1/runs/${each.id}`);
    return found === undefined ? json(404, { error: { code: "run_not_found", message: "No such run." } }) : json(200, found);
  } });
  return { client, calls };
}

describe("traces.get", () => {
  const family = () => [
    run("run-a", "2026-01-01T00:00:00.000Z"),
    run("run-c", "2026-01-01T00:00:03.000Z", "run-a"),
    run("run-b", "2026-01-01T00:00:01.000Z", "run-a"),
    run("run-d", "2026-01-01T00:00:04.000Z", "run-b")
  ];

  it("answers the root run with its children ordered by start time, each with its parent link", async () => {
    const { client } = server(family());
    const trace = await traces(client).get("trace-1");
    expect(trace.traceId).toBe("trace-1");
    expect(trace.roots.map(node => node.run.id)).toEqual(["run-a"]);
    const root = trace.roots[0]!;
    expect(root.parentId).toBeNull();
    expect(root.children.map(node => node.run.id)).toEqual(["run-b", "run-c"]);
    expect(root.children.map(node => node.parentId)).toEqual(["run-a", "run-a"]);
    expect(root.children[0]!.children.map(node => node.run.id)).toEqual(["run-d"]);
    expect(root.run).toMatchObject({ id: "run-a", status: "succeeded", startedAt: "2026-01-01T00:00:00.000Z", output: { answer: "run-a" } });
  });

  it("walks the tree parent first, and lists every run flat in start order", async () => {
    const { client } = server(family());
    const trace = await traces(client).get("trace-1");
    expect([...trace.walk()].map(node => node.run.id)).toEqual(["run-a", "run-b", "run-d", "run-c"]);
    expect(trace.nodes.map(node => node.run.id)).toEqual(["run-a", "run-b", "run-c", "run-d"]);
  });

  it("reads the list by traceId with the token, then each run by id", async () => {
    const { client, calls } = server(family());
    await traces(client).get("trace-1");
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/runs?traceId=trace-1&limit=100&offset=0`);
    expect(calls.slice(1).map(call => call.url).sort()).toEqual(["run-a", "run-b", "run-c", "run-d"].map(id => `${BASE}/studio/v1/runs/${id}`));
    expect(calls.every(call => call.method === "GET" && call.auth === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("pages through every page of the list", async () => {
    const { client, calls } = server(family(), 2);
    const trace = await traces(client).get("trace-1");
    expect(trace.nodes).toHaveLength(4);
    expect(calls.filter(call => call.url.includes("/runs?")).map(call => new URL(call.url).searchParams.get("offset"))).toEqual(["0", "2"]);
  });

  it("makes a run whose parent is not in the trace a root, and keeps several roots in start order", async () => {
    const { client } = server([run("run-z", "2026-01-01T00:00:09.000Z"), run("run-y", "2026-01-01T00:00:02.000Z", "run-elsewhere")]);
    const trace = await traces(client).get("trace-1");
    expect(trace.roots.map(node => node.run.id)).toEqual(["run-y", "run-z"]);
    expect(trace.roots[0]!.parentId).toBe("run-elsewhere");
  });

  it("answers a trace of one run with that run as the only node", async () => {
    const { client } = server([run("run-a", "2026-01-01T00:00:00.000Z")]);
    const trace = await traces(client).get("trace-1");
    expect([...trace.walk()].map(node => node.run.id)).toEqual(["run-a"]);
    expect(trace.roots[0]!.children).toEqual([]);
  });

  it("answers the typed 404 with a next step when no run has the trace id, and reads nothing more", async () => {
    const { client, calls } = server(family());
    const failure = await traces(client).get("no-such-trace").then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(RemoteAgentError);
    expect(failure).toMatchObject({ status: 404, code: "trace_not_found" });
    expect((failure as Error).message).toContain("no-such-trace");
    expect((failure as Error).message).toMatch(/runs\.list|traceId|trace id/i);
    expect(calls).toHaveLength(1);
  });

  it("refuses a bad trace id before any request", async () => {
    const { client, calls } = server(family());
    for (const bad of ["", "x".repeat(257), 1, null, undefined, ["a"], {}]) {
      const failure = await traces(client).get(bad).then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(RemoteAgentError);
      expect(failure).toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toEqual([]);
  });

  for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"]] as const) {
    it(`maps a ${status} on the list to the typed error without the token`, async () => {
      const client = connect(BASE, { token: TOKEN, fetch: async () => json(status, { error: { code, message: `refused, token ${TOKEN}` } }) });
      const failure = await traces(client).get("trace-1").then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(RemoteAgentError);
      expect(failure).toMatchObject({ status, code });
      expect(JSON.stringify([(failure as Error).message, (failure as RemoteAgentError).details])).not.toContain(TOKEN);
      if (status === 401) expect((failure as Error).message).toContain("connect(url, { token })");
    });
  }

  it("maps a refusal of one run read to the typed error without the token", async () => {
    const runs = family();
    const client = connect(BASE, { token: TOKEN, fetch: async (url) => {
      const href = String(url);
      if (href.includes("/runs?")) return json(200, { runs: runs.map(item), total: runs.length, nextOffset: null });
      return href.endsWith("/run-b") ? json(403, { error: { code: "forbidden", message: `no access for ${TOKEN}` } }) : json(200, runs.find(each => href.endsWith(`/${each.id}`)));
    } });
    const failure = await traces(client).get("trace-1").then(() => undefined, (error: unknown) => error);
    expect(failure).toMatchObject({ status: 403, code: "forbidden" });
    expect((failure as Error).message).not.toContain(TOKEN);
  });

  it("refuses a list answer without runs, naming the problem", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => json(200, { nope: true }) });
    await expect(traces(client).get("trace-1")).rejects.toMatchObject({ status: null, code: "invalid_response" });
  });

  it("passes an abort signal to every request", async () => {
    const { client, calls } = server(family());
    const controller = new AbortController();
    await traces(client).get("trace-1", { signal: controller.signal });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls.every(call => call.signal !== undefined && call.signal !== null)).toBe(true);
    const aborted = new AbortController();
    aborted.abort();
    await expect(traces(client).get("trace-1", { signal: aborted.signal })).rejects.toBeDefined();
  });

  it("keeps every run, and ends the walk, when the parent links form a cycle", async () => {
    const { client } = server([run("run-a", "2026-01-01T00:00:00.000Z", "run-b"), run("run-b", "2026-01-01T00:00:01.000Z", "run-a")]);
    const trace = await traces(client).get("trace-1");
    expect([...trace.walk()].map(node => node.run.id).sort()).toEqual(["run-a", "run-b"]);
  });
});
