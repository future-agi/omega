// gwcv2 S6 (with rsi #5569): serverAuthUser, the live serve request's verified user, on every bridge request that
// (re)enters a non-explicit LangGraph entry: run, replay and update-and-continue. Deterministic client/protocol
// contract only (injected fetch); the Python suite supplies the real bridge proof.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeEntryKind } from "./kind.js";
import type { BridgeDescribedEntry } from "./protocol.js";
import { BridgeThreadStore } from "./thread-state.js";

const USER = { identity: "alice", permissions: ["threads:read"], display: { name: "Alice" } };
const sse = (kind: string, value: unknown) => `event: ${kind}\ndata: ${JSON.stringify(value)}\n\n`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

function recording() {
  const bodies: Array<Record<string, unknown>> = [];
  const client = new BridgeClient({ port: 1, token: "simulation-only" }, async (_url, init) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(sse("final", { output: "done" }), { headers: { "content-type": "text/event-stream" } });
  });
  return { client, bodies };
}

async function drain(stream: AsyncGenerator<unknown, unknown>): Promise<void> { for await (const _frame of stream) { /* frames are not under test */ } }

describe("the bridge client sends serverAuthUser on replay and update-and-continue", () => {
  it("a checkpoint replay carries the request's serverAuthUser", async () => {
    const { client, bodies } = recording();
    await drain(client.replay("thread-1", { entryId: "graph", runId: "run-1", checkpointId: "sdk-1", traceparent: "", contentLane: true,
      serverAuthUser: USER } as never, undefined));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.serverAuthUser).toEqual(USER);
  });

  it("an update-and-continue carries the request's serverAuthUser", async () => {
    const { client, bodies } = recording();
    await drain(client.updateAndContinue("thread-1", { entryId: "graph", runId: "run-1", checkpointId: "sdk-1", values: { note: "x" }, traceparent: "",
      contentLane: true, serverAuthUser: USER } as never, undefined));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.serverAuthUser).toEqual(USER);
  });

  it("neither sends the key when the request has no user", async () => {
    const { client, bodies } = recording();
    await drain(client.replay("thread-1", { entryId: "graph", runId: "run-1", checkpointId: "sdk-1", traceparent: "", contentLane: true }, undefined));
    await drain(client.updateAndContinue("thread-1", { entryId: "graph", runId: "run-1", checkpointId: "sdk-1", values: {}, traceparent: "", contentLane: true }, undefined));
    expect(bodies.map(body => Object.hasOwn(body, "serverAuthUser"))).toEqual([false, false]);
  });
});

describe("a run sets serverAuthUser only for a non-explicit LangGraph entry (bootstrap.py accepts it nowhere else)", () => {
  const base: BridgeDescribedEntry = { id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: [], requiredEnv: [] };
  async function run(entry: BridgeDescribedEntry) {
    const root = await mkdtemp(path.join(tmpdir(), "bridge-auth-user-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const { client, bodies } = recording();
    const body = bridgeEntryKind.load({ omegaBridgeEntry: true, entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" });
    const app = body.fixture.app as unknown as { runWorkflow(workflow: unknown, input: unknown, options: Record<string, unknown>): Promise<{ status: string }> };
    const result = await app.runWorkflow(body.workflow, "hello", { studioServerAuthUser: USER });
    return { status: result.status, body: bodies.at(-1)! };
  }

  it("a LangGraph entry's run carries it", async () => {
    const { status, body } = await run(base);
    expect(status).toBe("succeeded");
    expect(body.serverAuthUser).toEqual(USER);
  });

  it.each([
    ["another framework's entry", { ...base, framework: "crewai" }],
    ["an explicit entry (a callable; it describes no framework)", { id: "agent", label: "agent", state: "replay", streams: [], requiredEnv: [] } as BridgeDescribedEntry]
  ])("%s's run carries none and is not refused", async (_label, entry) => {
    const { status, body } = await run(entry);
    expect(status).toBe("succeeded");
    expect(Object.hasOwn(body, "serverAuthUser")).toBe(false);
  });
});
