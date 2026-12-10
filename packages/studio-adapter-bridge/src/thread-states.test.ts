// Deterministic wire checks for native LangGraph ThreadState rows on POST /history with "snapshot": true.
// SDK proof is sdks/python/omega_bridge/test_langgraph_thread_state_shape.py. Rows follow langgraph_sdk ThreadState; metadata
// carries only the closed allowlist of omega_bridge/metadata_policy.py (source, step, parents).
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import { bridgeApp } from "./events.js";
import * as protocol from "./protocol.js";

// Local shapes keep BASE collectable: it must fail assertions, not imports or typechecking.
type Options = { checkpointId?: string; before?: string };
type Result = { status: string; states?: unknown[] };
type Parser = (value: unknown, entry: string, thread: string, limit: number) => Result;
type States = (entry: string, thread: string, limit: number, options?: Options, timeoutMs?: number) => Promise<Result>;
const parse = (value: unknown, limit = 2): Result => (protocol as unknown as { parseThreadStates: Parser }).parseThreadStates(value, "chosen", "stable", limit);
const connection = { port: 12345, token: "fixture-token" };
const ref = (id: string) => ({ thread_id: "stable", checkpoint_ns: "", checkpoint_id: id, checkpoint_map: null });
function row(id = "sdk-2", parent: string | null = "sdk-1"): Record<string, unknown> {
  const interrupts = [{ value: { question: "Approve?" }, id: "0123456789abcdef0123456789abcdef" }];
  return {
    values: { total: 3 }, next: ["ask"], checkpoint: ref(id), metadata: { source: "loop", step: 1, parents: {} },
    created_at: "2026-11-19T18:49:09.158448+00:00", parent_checkpoint: parent === null ? null : ref(parent),
    tasks: [{ id: "288aeb2b-0fb5-e1b6-f14f-52c59d153f4b", name: "ask", path: ["__pregel_pull", "ask"], error: null, interrupts,
      checkpoint: null, state: null, result: null }],
    interrupts
  };
}
const body = (states: unknown[] = [row(), row("sdk-1", null)]) => ({ entryId: "chosen", threadId: "stable", checkpoints: states });
const states = (client: BridgeClient): States => ((client as unknown as { threadStates: States }).threadStates).bind(client);

describe("native ThreadState rows on the history route (deterministic, not SDK proof)", () => {
  it("TS-PARSE accepts exact ThreadState rows, newest first within the limit", () => {
    expect(parse(body())).toEqual({ status: "ok", states: [row(), row("sdk-1", null)] });
    const finished = { ...row("sdk-3"), next: [], tasks: [], interrupts: [], metadata: { source: "update", step: 3, parents: { "": "sdk-2" } } };
    const failed = { ...row("sdk-4"), tasks: [{ ...(row().tasks as object[])[0], error: "RuntimeError('kaboom')", interrupts: [], result: { total: 1 } }], interrupts: [] };
    expect(parse(body([finished, failed]))).toMatchObject({ status: "ok" });
    expect(parse(body([]), 1)).toEqual({ status: "ok", states: [] });
  });

  it("TS-PARSE-STRICT refuses extra or missing keys, unknown metadata keys and wrong value types", () => {
    const bad: Array<Record<string, unknown>> = [
      { ...row(), extra: 1 },
      (({ created_at: _c, ...rest }) => rest)(row()),
      { ...row(), metadata: { source: "loop", step: 1, parents: {}, tenant_note: "x" } },
      { ...row(), metadata: { source: "elsewhere" } },
      { ...row(), metadata: { step: "1" } },
      { ...row(), metadata: { parents: { "": 3 } } },
      { ...row(), checkpoint: { ...ref("sdk-2"), checkpoint_ns: "ask:1" } },
      { ...row(), checkpoint: { ...ref("sdk-2"), thread_id: "other" } },
      { ...row(), checkpoint: { ...ref("sdk-2"), extra: 1 } },
      { ...row(), next: "ask" },
      { ...row(), created_at: 7 },
      { ...row(), tasks: [{ ...(row().tasks as object[])[0], state: {} }] },
      { ...row(), tasks: [{ ...(row().tasks as object[])[0], extra: 1 }] },
      { ...row(), interrupts: [{ value: 1 }] }
    ];
    for (const item of bad) expect(parse(body([item])), JSON.stringify(item)).toEqual({ status: "invalid" });
    expect(parse(body(), 1)).toEqual({ status: "invalid" });
    expect(parse({ ...body(), extra: 1 })).toEqual({ status: "invalid" });
  });

  it("TS-CLIENT sends snapshot with checkpoint_id/before only when given, and keeps the default history body", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = new BridgeClient(connection, async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json(body());
    });
    expect(await states(client)("chosen", "stable", 2)).toEqual({ status: "ok", states: [row(), row("sdk-1", null)] });
    await states(client)("chosen", "stable", 2, { checkpointId: "sdk-2" });
    await states(client)("chosen", "stable", 2, { before: "sdk-3" });
    expect(calls.map(call => call.body)).toEqual([
      { entryId: "chosen", limit: 2, snapshot: true },
      { entryId: "chosen", limit: 2, snapshot: true, checkpoint_id: "sdk-2" },
      { entryId: "chosen", limit: 2, snapshot: true, before: "sdk-3" }
    ]);
    expect(calls[0]!.url).toMatch(/\/omega-bridge\/v1\/threads\/stable\/history$/);
    await client.history("chosen", "stable", 2);
    expect(calls.at(-1)!.body).toEqual({ entryId: "chosen", limit: 2 });
  });

  it("TS-CLIENT-OUTCOMES maps busy, too-large, unsupported, invalid and transport failure", async () => {
    const answer = (response: () => Response) => states(new BridgeClient(connection, async () => response()))("chosen", "stable", 2);
    expect(await answer(() => Response.json({ error: "thread_busy" }, { status: 409 }))).toEqual({ status: "busy" });
    expect(await answer(() => Response.json({ error: "checkpoint_history_too_large" }, { status: 413 }))).toEqual({ status: "too-large" });
    expect(await answer(() => Response.json({ error: "checkpoint_history_unsupported" }, { status: 409 }))).toEqual({ status: "unsupported" });
    expect(await answer(() => Response.json({ error: "checkpoint_history_invalid_request" }, { status: 400 }))).toEqual({ status: "invalid" });
    expect(await answer(() => { throw new Error("reset"); })).toEqual({ status: "failed" });
    let sent = 0;
    const counted = states(new BridgeClient(connection, async () => { sent++; return Response.json(body()); }));
    for (const options of [{ checkpointId: "" }, { before: "" }, { checkpointId: "a".repeat(201) }, { checkpointId: "a/b" }]) {
      expect(await counted("chosen", "stable", 2, options)).toEqual({ status: "invalid" });
    }
    expect(await counted("chosen", "stable", 0)).toEqual({ status: "invalid" });
    expect(sent).toBe(0);
  });

  it("TS-MASK the app seam masks bridge.env values and the token in every row, and withholds when masking fails", async () => {
    const entry = { id: "chosen", label: "Chosen", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: [],
      checkpointReplay: "idle-root-sdk-v1" } as const;
    const secretRow = { ...row(), values: { note: "uses env-value-0451 and fixture-token" },
      tasks: [{ ...(row().tasks as object[])[0], error: "ValueError('env-value-0451')", result: { echoed: "fixture-token" },
        interrupts: [{ value: { ask: "env-value-0451" }, id: "i1" }] }],
      interrupts: [{ value: { ask: "fixture-token" }, id: "i2" }] };
    let answer: unknown = body([secretRow]);
    const client = new BridgeClient(connection, async () => Response.json(answer));
    const app = bridgeApp({ entry, client, threads: undefined as never, hidden: ["fixture-token", "env-value-0451", "ab\",\"cd"], lastLine: () => "" },
      { id: "chosen" } as never) as unknown as { readBridgeThreadStates?: (threadId: string, limit: number, options?: Options) => Promise<Result> };
    const masked = await app.readBridgeThreadStates!("stable", 2);
    expect(masked.status).toBe("ok");
    expect(JSON.stringify(masked)).not.toMatch(/env-value-0451|fixture-token/);
    // A hidden spelling that only appears across a JSON separator cannot be masked leaf by leaf: the rows are withheld.
    answer = body([{ ...row(), values: { parts: ["ab", "cd"] } }]);
    expect(await app.readBridgeThreadStates!("stable", 2)).toEqual({ status: "failed" });
    const plain = bridgeApp({ entry: { ...entry, checkpointReplay: undefined }, client, threads: undefined as never, hidden: [], lastLine: () => "" },
      { id: "chosen" } as never) as unknown as { readBridgeThreadStates?: (threadId: string, limit: number) => Promise<Result> };
    expect(await plain.readBridgeThreadStates!("stable", 2)).toEqual({ status: "unsupported" });
  });
});
