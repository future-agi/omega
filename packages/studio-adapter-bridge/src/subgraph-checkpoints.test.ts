// The Studio-side composition of the bridge's two reads: childrenOf (which declared child namespaces a root checkpoint
// ran) and the anchored namespace history (which of their checkpoints came from THAT root checkpoint). Scripted wire only.
import { describe, expect, it } from "vitest";
import { BridgeClient } from "./client.js";
import * as bridge from "./subgraph-checkpoints.js";

const connection = { port: 12345, token: "fixture-token" };
type Row = { checkpoint_id: string; parent_checkpoint_id: string | null; checkpoint_ns: string; next: string[]; values: unknown; root_checkpoint_id: string; created_at: string };
const row = (ns: string, id: string, root: string, at: string, next: string[] = []): Row =>
  ({ checkpoint_id: id, parent_checkpoint_id: null, checkpoint_ns: ns, next, values: { secret: "never-forwarded" }, root_checkpoint_id: root, created_at: at });
const SCRIPT: Record<string, Row[]> = {
  "sub:t1": [row("sub:t1", "c3", "root-2", "2026-11-20T00:00:03+00:00"), row("sub:t1", "c2", "root-2", "2026-11-20T00:00:02+00:00", ["two"]), row("sub:t1", "c1", "root-1", "2026-11-20T00:00:01+00:00", ["one"])],
  "other:t2": [row("other:t2", "d1", "root-2", "2026-11-20T00:00:02.5+00:00", ["x"])]
};
function client(children: Array<{ name: string; checkpoint_ns: string }>, calls: unknown[] = [], busy = false) {
  return new BridgeClient(connection, async (_url, init) => {
    const request = JSON.parse(String(init.body)) as { checkpoint_ns?: string; childrenOf?: string; limit: number; anchors?: boolean };
    calls.push(request);
    if (busy) return Response.json({ error: "thread_busy" }, { status: 409 });
    const base = { entryId: "chosen", threadId: "stable" };
    if (request.childrenOf !== undefined) return Response.json({ ...base, checkpoints: [], children });
    return Response.json({ ...base, checkpoints: SCRIPT[request.checkpoint_ns!]!.slice(0, request.limit) });
  });
}
const read = (instance: BridgeClient, root = "root-2") =>
  (bridge as unknown as { readSubgraphCheckpoints: (c: BridgeClient, e: string, t: string, r: string) => Promise<unknown> }).readSubgraphCheckpoints(instance, "chosen", "stable", root);

describe("subgraph checkpoints of a root checkpoint", () => {
  it("SUBGRAPH-READ-COMPOSE lists only the checkpoints whose root anchor is the requested root, newest first, without values", async () => {
    const calls: unknown[] = [];
    const result = await read(client([{ name: "sub", checkpoint_ns: "sub:t1" }, { name: "other", checkpoint_ns: "other:t2" }], calls));
    expect(result).toEqual({ status: "ok", items: [
      { checkpoint_id: "c3", checkpoint_ns: "sub:t1", name: "sub", next: [], created_at: "2026-11-20T00:00:03+00:00" },
      { checkpoint_id: "d1", checkpoint_ns: "other:t2", name: "other", next: ["x"], created_at: "2026-11-20T00:00:02.5+00:00" },
      { checkpoint_id: "c2", checkpoint_ns: "sub:t1", name: "sub", next: ["two"], created_at: "2026-11-20T00:00:02+00:00" }
    ] });
    expect(JSON.stringify(result)).not.toContain("never-forwarded");
    expect(calls[0]).toEqual({ entryId: "chosen", limit: 1, childrenOf: "root-2" });
    expect(calls.slice(1)).toEqual([{ entryId: "chosen", limit: 100, checkpoint_ns: "sub:t1", anchors: true }, { entryId: "chosen", limit: 100, checkpoint_ns: "other:t2", anchors: true }]);
  });

  it("SUBGRAPH-READ-EMPTY-AND-BUSY answers an empty list when no child ran, and passes thread_busy through", async () => {
    expect(await read(client([]))).toEqual({ status: "ok", items: [] });
    expect(await read(client([], [], true))).toEqual({ status: "busy" });
    expect(await read(client([{ name: "sub", checkpoint_ns: "sub:t1" }]), "root-none")).toEqual({ status: "ok", items: [] });
  });
});
