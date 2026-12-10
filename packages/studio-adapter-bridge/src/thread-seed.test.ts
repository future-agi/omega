// Deterministic omega-bridge/1 wire for native thread seeding (LangGraph threads.create supersteps); no child or SDK.
// Python side: sdks/python/omega_bridge/bootstrap.py Handler.seed + adapters/langgraph.py seed_thread, proven against the
// real SDK by sdks/python/omega_bridge/test_langgraph_thread_seed.py. Missing methods fail named assertions on BASE.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentWorkflowRunOutput } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeApp } from "./events.js";
import { bridgeWorkflow } from "./kind.js";
import { BridgeThreadStore } from "./thread-state.js";

type Update = { values?: Record<string, unknown>; as_node: string; command?: Record<string, unknown> };
type Superstep = { updates: Update[] };
type SeedResult = { status: string; checkpointId?: string; next?: string[]; values?: unknown };
type Seed = (entryId: string, threadId: string, supersteps: Superstep[], timeoutMs?: number) => Promise<SeedResult>;
const connection = { port: 12345, token: "fixture-token" };
const SUPERSTEPS: Superstep[] = [
  { updates: [{ values: { total: 5 }, as_node: "first" }] },
  { updates: [{ command: { update: { note: "routed" }, goto: "last" }, as_node: "first" }] }
];
const SEEDED = { status: "seeded", entryId: "graph", threadId: "thread /雪", checkpointId: "sdk-2", next: ["last"], values: { total: 5, note: "routed" } };

function seed(client: BridgeClient, id: string): Seed {
  const operation = (client as unknown as { seed?: Seed }).seed;
  expect(operation, `${id}: the client must expose native thread seeding`).toBeTypeOf("function");
  return operation!.bind(client);
}
function scripted(reply: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = new BridgeClient(connection, async (url, init) => { calls.push({ url, init }); return reply(); });
  return { client, calls };
}

describe("bridge native thread seed wire (deterministic transport, not SDK proof)", () => {
  it("SEED-CLIENT-WIRE posts the supersteps once to the encoded seed route and maps the seeded reply", async () => {
    const { client, calls } = scripted(() => Response.json(SEEDED));
    expect(await seed(client, "SEED-CLIENT-WIRE")("graph", "thread /雪", SUPERSTEPS, 5_000))
      .toEqual({ status: "seeded", checkpointId: "sdk-2", next: ["last"], values: { total: 5, note: "routed" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:12345/omega-bridge/v1/threads/thread%20%2F%E9%9B%AA/seed");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error",
      headers: { authorization: "Bearer fixture-token", accept: "application/json", "content-type": "application/json" } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ entryId: "graph", supersteps: SUPERSTEPS });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it("SEED-CLIENT-BOUNDS refuses out-of-bounds supersteps locally, without a request", async () => {
    const { client, calls } = scripted(() => Response.json(SEEDED));
    const operation = seed(client, "SEED-CLIENT-BOUNDS");
    const one: Update = { values: { total: 1 }, as_node: "first" };
    for (const supersteps of [[], [{ updates: [] }], Array.from({ length: 257 }, () => ({ updates: [one] })),
      [{ updates: Array.from({ length: 129 }, () => one) }]] as Superstep[][]) {
      expect(await operation("graph", "thread", supersteps)).toEqual({ status: "invalid" });
    }
    expect(calls).toHaveLength(0);
  });

  it("SEED-CLIENT-BODY-CAP refuses a body over the sized cap locally (too_large) and maps 413 thread_seed_too_large; a body over 1 MiB within the cap is sent", async () => {
    const big = (bytes: number): Superstep[] => [{ updates: [{ values: { blob: "x".repeat(bytes) }, as_node: "first" }] }];
    const sent = scripted(() => Response.json(SEEDED));
    expect((await seed(sent.client, "SEED-CLIENT-BODY-CAP")("graph", "thread /雪", big(2 * 1048576))).status).toBe("seeded");
    expect(sent.calls).toHaveLength(1);
    const refused = scripted(() => Response.json(SEEDED));
    expect(await seed(refused.client, "SEED-CLIENT-BODY-CAP")("graph", "thread", big(64 * 1048576 + 1))).toEqual({ status: "too_large" });
    expect(refused.calls).toHaveLength(0);
    const server = scripted(() => Response.json({ error: "thread_seed_too_large" }, { status: 413 }));
    expect(await seed(server.client, "SEED-CLIENT-BODY-CAP")("graph", "thread", SUPERSTEPS)).toEqual({ status: "too_large" });
    expect(server.calls).toHaveLength(1);
  });

  it("SEED-CLIENT-OUTCOMES maps refusals and treats unknown settlement as ambiguous, never retrying", async () => {
    const cases: Array<[() => Response | Promise<Response>, SeedResult]> = [
      [() => Response.json({ error: "thread_busy" }, { status: 409 }), { status: "busy" }],
      [() => Response.json({ error: "thread_not_empty" }, { status: 409 }), { status: "not_empty" }],
      [() => Response.json({ error: "thread_seed_unsupported" }, { status: 409 }), { status: "unsupported" }],
      [() => Response.json({ error: "invalid_thread_seed_request" }, { status: 400 }), { status: "invalid" }],
      [() => Response.json({ error: "invalid_thread_seed" }, { status: 422 }), { status: "invalid" }],
      [() => Response.json({ error: "thread_seed_failed" }, { status: 500 }), { status: "ambiguous" }],
      [() => Response.json({ ...SEEDED, threadId: "other" }), { status: "ambiguous" }],
      [() => Response.json({ ...SEEDED, extra: true }), { status: "ambiguous" }],
      [() => Response.json({ ...SEEDED, next: "last" }), { status: "ambiguous" }],
      [() => new Response("not json", { status: 200 }), { status: "ambiguous" }],
      [() => Promise.reject(new Error("socket hang up")), { status: "ambiguous" }]
    ];
    for (const [reply, expected] of cases) {
      const { client, calls } = scripted(reply);
      expect(await seed(client, "SEED-CLIENT-OUTCOMES")("graph", "thread /雪", SUPERSTEPS)).toEqual(expected);
      expect(calls).toHaveLength(1);
    }
  });

  it("SEED-APP-GATE exposes seedBridgeThread only for native LangGraph entries with replay and state-edit capability", async () => {
    const roots: string[] = [];
    try {
      const full = { id: "graph", label: "Graph", framework: "langgraph", state: "native" as const, streams: [], interrupts: true,
        requiredEnv: [], checkpointReplay: "idle-root-sdk-v1" as const, stateEdit: "native-update-only-v1" as const };
      const { stateEdit: _edit, ...noEdit } = full;
      for (const [entry, sent] of [[full, 1], [noEdit, 0], [{ ...full, framework: "crewai" }, 0], [{ ...full, state: "replay" as const }, 0]] as const) {
        const root = mkdtempSync(path.join(tmpdir(), "bridge-seed-gate-"));
        roots.push(root);
        const { client, calls } = scripted(() => Response.json({ ...SEEDED, threadId: "thread" }));
        const app = bridgeApp({ entry, client, threads: new BridgeThreadStore(root, entry.id), hidden: [], lastLine: () => "" }, bridgeWorkflow(entry)) as
          ReturnType<typeof bridgeApp> & { seedBridgeThread?: (threadId: string, supersteps: Superstep[]) => Promise<SeedResult> };
        expect(app.seedBridgeThread, "SEED-APP-GATE: the bridge app must expose seedBridgeThread").toBeTypeOf("function");
        const result = await app.seedBridgeThread!("thread", SUPERSTEPS);
        expect(result.status).toBe(sent === 1 ? "seeded" : "unsupported");
        expect(calls).toHaveLength(sent);
        // Seeding is not a run: no Omega run output, no thread-file write.
        expect((result as Partial<AgentWorkflowRunOutput>).steps).toBeUndefined();
        expect(new BridgeThreadStore(root, entry.id).read("thread")).toBeUndefined();
      }
    } finally { for (const root of roots) rmSync(root, { recursive: true, force: true }); }
  });
});
