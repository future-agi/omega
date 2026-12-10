// Deterministic wire checks only; SDK/namespace declaration proof is in the Python runner.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import * as protocol from "./protocol.js";

// Local shapes keep BASE collectable: it must fail assertions, not imports/typechecking.
type Checkpoint = {
  checkpoint_id: string; parent_checkpoint_id: string | null;
  checkpoint_ns: string; next: string[]; values: unknown;
};
type Result = { status: "ok"; checkpoints: Checkpoint[] }
  | { status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
type Parser = (value: unknown, entry: string, thread: string, limit: number, checkpoint_ns?: string) => Result;
type History = (entry: string, thread: string, limit: number, timeoutMs?: number, checkpoint_ns?: string) => Promise<Result>;
const parse = protocol.parseHistory as unknown as Parser;
const connection = { port: 12345, token: "fixture-token" };
const namespace = "nested:task-a|leaf:task-b";
function rows(checkpoint_ns = namespace): Checkpoint[] {
  return [
    { checkpoint_id: "sdk-newer", parent_checkpoint_id: "sdk-older", checkpoint_ns, next: [], values: { total: 4 } },
    { checkpoint_id: "sdk-older", parent_checkpoint_id: null, checkpoint_ns, next: ["two"], values: { total: 3 } }
  ];
}
const body = (checkpoints = rows()) => ({ entryId: "chosen", threadId: "stable", checkpoints });
const history = (client: BridgeClient): History => (client.history as unknown as History).bind(client);

describe("declared-subgraph history wire (deterministic, not SDK proof)", () => {
  it("R11-HISTORY-PARSER-NAMESPACE retains the requested namespace, native ids, order and limit", () => {
    for (const checkpoint_ns of ["nested:task-a", namespace]) {
      const checkpoints = rows(checkpoint_ns);
      expect(parse(body(checkpoints), "chosen", "stable", 2, checkpoint_ns))
        .toEqual({ status: "ok", checkpoints });
      expect(parse(body(checkpoints.slice(0, 1)), "chosen", "stable", 1, checkpoint_ns))
        .toEqual({ status: "ok", checkpoints: checkpoints.slice(0, 1) });
    }
  });

  it("R11-HISTORY-CLIENT-NAMESPACE forwards checkpoint_ns separately and checks the matching response", async () => {
    const calls: RequestInit[] = [];
    let answer = body();
    const operation = history(new BridgeClient(connection, async (_url, init) => {
      calls.push(init);
      return Response.json(answer);
    }));
    expect(await operation("chosen", "stable", 2, 5_000, namespace))
      .toEqual({ status: "ok", checkpoints: rows() });
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ entryId: "chosen", limit: 2, checkpoint_ns: namespace });
    // Root or sibling rows must not be accepted as fallback for a requested child.
    for (const other of ["", "nested:other-task", "nested:task-a|leaf:other-task"]) {
      answer = body(rows(other));
      expect(await operation("chosen", "stable", 2, 5_000, namespace)).toEqual({ status: "invalid" });
    }
  });

  it("R11-HISTORY-CLIENT-INVALID-NAMESPACE rejects malformed or unbounded namespaces before transport", async () => {
    let sent = 0;
    const operation = history(new BridgeClient(connection, async () => {
      sent++;
      return Response.json(body(rows("")));
    }));
    for (const value of [null, true, 1, [], {}, "x".repeat(1025), "nested:\n", "nested:\u0000"]) {
      expect(await operation("chosen", "stable", 2, 5_000, value as string)).toEqual({ status: "invalid" });
    }
    expect(sent).toBe(0);
  });

  it("R11-HISTORY-ROOT-CONTROL leaves the omitted namespace request and root parser unchanged", async () => {
    const checkpoints = rows("");
    const calls: RequestInit[] = [];
    const operation = history(new BridgeClient(connection, async (_url, init) => {
      calls.push(init);
      return Response.json(body(checkpoints));
    }));
    expect(await operation("chosen", "stable", 2)).toEqual({ status: "ok", checkpoints });
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ entryId: "chosen", limit: 2 });
    expect(parse(body(checkpoints), "chosen", "stable", 2)).toEqual({ status: "ok", checkpoints });
    expect(parse(body(), "chosen", "stable", 2)).toEqual({ status: "invalid" });
  });

  it("R11-HISTORY-STRICT-CONTROL keeps own-field, finite-JSON and limit refusals", () => {
    const root = rows("");
    for (const value of [
      { ...body(root), extra: true }, Object.create(body(root)),
      body([{ ...root[0]!, values: NaN }]), body([{ ...root[0]!, checkpoint_ns: null } as unknown as Checkpoint]),
      body([{ ...root[0]!, extra: true } as Checkpoint]), body(root)
    ]) {
      expect(parse(value, "chosen", "stable", 1)).toEqual({ status: "invalid" });
    }
  });
});

describe("anchored declared-subgraph history wire", () => {
  const anchored = (checkpoint_ns = namespace) => rows(checkpoint_ns).map((row, i) => ({ ...row, root_checkpoint_id: "root-cp", created_at: `2026-11-20T00:00:0${i}+00:00` }));
  type AnchoredParser = (value: unknown, entry: string, thread: string, limit: number, ns: string, anchors: boolean) => Result;
  type AnchoredHistory = (entry: string, thread: string, limit: number, timeoutMs: number, ns: string, anchors: boolean) => Promise<Result>;

  it("SUBGRAPH-HISTORY-ANCHORS-PARSER accepts root_checkpoint_id and created_at only when anchors were asked, and then requires them", () => {
    const parser = protocol.parseHistory as unknown as AnchoredParser;
    expect(parser(body(anchored() as never), "chosen", "stable", 2, namespace, true)).toEqual({ status: "ok", checkpoints: anchored() });
    expect(parser(body(rows()), "chosen", "stable", 2, namespace, true)).toEqual({ status: "invalid" });
    expect(parser(body(anchored() as never), "chosen", "stable", 2, namespace, false)).toEqual({ status: "invalid" });
    expect(parser(body(anchored().map((row) => ({ ...row, root_checkpoint_id: "" })) as never), "chosen", "stable", 2, namespace, true)).toEqual({ status: "invalid" });
    expect(parser(body(anchored().map((row) => ({ ...row, created_at: 7 })) as never), "chosen", "stable", 2, namespace, true)).toEqual({ status: "invalid" });
  });

  it("SUBGRAPH-HISTORY-ANCHORS-CLIENT sends anchors:true only for a child namespace and never for root history", async () => {
    const calls: RequestInit[] = [];
    const operation = (client: BridgeClient) => (client.history as unknown as AnchoredHistory).bind(client);
    const ask = operation(new BridgeClient(connection, async (_url, init) => { calls.push(init); return Response.json(body(anchored() as never)); }));
    expect(await ask("chosen", "stable", 2, 5_000, namespace, true)).toEqual({ status: "ok", checkpoints: anchored() });
    expect(JSON.parse(String(calls[0]!.body))).toEqual({ entryId: "chosen", limit: 2, checkpoint_ns: namespace, anchors: true });
    expect(await ask("chosen", "stable", 2, 5_000, "", true)).toEqual({ status: "invalid" });
    expect(calls).toHaveLength(1);
  });
});

describe("root checkpoint child namespaces wire (childrenOf)", () => {
  type Children = { status: "ok"; children: Array<{ name: string; checkpoint_ns: string }> } | { status: "unsupported" | "busy" | "too-large" | "invalid" | "failed" };
  type ChildrenCall = (entry: string, thread: string, rootCheckpointId: string, timeoutMs?: number) => Promise<Children>;
  const answer = (children: unknown) => ({ entryId: "chosen", threadId: "stable", checkpoints: [], children });
  const call = (client: BridgeClient): ChildrenCall => ((client as unknown as { historyChildren: ChildrenCall }).historyChildren).bind(client);

  it("SUBGRAPH-CHILDREN-CLIENT sends childrenOf with the root checkpoint id and returns exactly the named children", async () => {
    const sent: RequestInit[] = [];
    const children = [{ name: "sub", checkpoint_ns: "sub:task-1" }];
    const ask = call(new BridgeClient(connection, async (_url, init) => { sent.push(init); return Response.json(answer(children)); }));
    expect(await ask("chosen", "stable", "root-cp", 5_000)).toEqual({ status: "ok", children });
    expect(JSON.parse(String(sent[0]!.body))).toEqual({ entryId: "chosen", limit: 1, childrenOf: "root-cp" });
  });

  it("SUBGRAPH-CHILDREN-STRICT refuses malformed children, a blank id, extra keys, and maps busy/unsupported/oversize", async () => {
    for (const bad of ["x", [{ name: "", checkpoint_ns: "sub:1" }], [{ name: "sub", checkpoint_ns: "" }], [{ name: "sub", checkpoint_ns: "sub:1", extra: 1 }], [{ name: "sub" }]]) {
      const ask = call(new BridgeClient(connection, async () => Response.json(answer(bad))));
      expect(await ask("chosen", "stable", "root-cp"), JSON.stringify(bad)).toEqual({ status: "invalid" });
    }
    const missing = call(new BridgeClient(connection, async () => Response.json({ entryId: "chosen", threadId: "stable", checkpoints: [] })));
    expect(await missing("chosen", "stable", "root-cp")).toEqual({ status: "invalid" });
    let sent = 0;
    const blank = call(new BridgeClient(connection, async () => { sent++; return Response.json(answer([])); }));
    expect(await blank("chosen", "stable", "  ")).toEqual({ status: "invalid" });
    expect(sent).toBe(0);
    for (const [status, error, want] of [[409, "thread_busy", "busy"], [409, "checkpoint_history_unsupported", "unsupported"], [413, "x", "too-large"], [400, "x", "invalid"], [500, "x", "failed"]] as const) {
      const ask = call(new BridgeClient(connection, async () => Response.json({ error }, { status })));
      expect(await ask("chosen", "stable", "root-cp")).toEqual({ status: want });
    }
  });
});
