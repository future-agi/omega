// A keyed write on a run store URL runs inside the write-key store's transaction and its answer is sent after the commit
// (write-receipts.ts receipted). Every keyed write route under that transaction answers through reply.json; a route that
// reached for another reply path (head, html, error, stream) would send before the commit, so the write fails and is
// rolled back instead. Synthetic route, state and reply: no server, no database.
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { StudioRoute, StudioRouteContext } from "../routes/route.js";
import { receipted } from "./write-receipts.js";

function keyedContext() {
  const req = Object.assign(Readable.from([Buffer.from("{}")]), {
    headers: { "idempotency-key": "key-reply-guard", "content-type": "application/json" }, rawHeaders: [], method: "POST", url: "/studio/v1/synthetic"
  }) as unknown as IncomingMessage;
  const res = { headersSent: false, setHeader: vi.fn(), getHeader: vi.fn(() => undefined) } as unknown as ServerResponse;
  const reply = { res, json: vi.fn(), head: vi.fn(), html: vi.fn(), error: vi.fn(), stream: vi.fn(() => res), redact: {} };
  const reservation = { key: "key-reply-guard", fingerprint: "f", createdAt: "2026-11-22T00:00:00.000Z" };
  let committed = false, rolledBack = false;
  const writeKeys = {
    begin: vi.fn(async () => ({ kind: "new" as const, reservation })),
    complete: vi.fn(async () => undefined),
    abandon: vi.fn(async () => undefined),
    transact: async <T>(body: () => Promise<T>): Promise<T> => {
      try { const result = await body(); committed = true; return result; } catch (error) { rolledBack = true; throw error; }
    }
  };
  const state = { maxBodyBytes: 1_000_000, devStore: { runStoreExternal: true, records: { writeKeys } }, controls: {} };
  const context = { state, url: new URL("http://127.0.0.1/studio/v1/synthetic"), params: {}, req, res, reply } as unknown as StudioRouteContext;
  return { context, reply, writeKeys, outcome: () => ({ committed, rolledBack }) };
}

const route = (handle: StudioRoute["handle"]): StudioRoute =>
  ({ method: "POST", path: "/studio/v1/synthetic", group: "api", operationId: "syntheticKeyedWrite", handle }) as StudioRoute;

describe("a keyed write inside a run store transaction", () => {
  it("A-KEYED-WRITE-THAT-ANSWERS-OUTSIDE-REPLY-JSON-IS-ROLLED-BACK-AND-SENDS-NOTHING", async () => {
    for (const path of ["stream", "html", "head", "error"] as const) {
      const f = keyedContext();
      const streamed = route(async (context) => {
        const reply = context.reply as unknown as Record<string, (...args: unknown[]) => unknown>;
        reply[path]!(200, "", {});
        context.reply.json(200, { ok: true });
      });
      await expect(receipted(streamed, f.context)).rejects.toThrow(/answers only through reply\.json/);
      expect(f.outcome()).toEqual({ committed: false, rolledBack: true });
      for (const sent of [f.reply.stream, f.reply.html, f.reply.head, f.reply.error, f.reply.json]) expect(sent).not.toHaveBeenCalled();
      expect(f.writeKeys.complete).not.toHaveBeenCalled();
    }
  });

  it("(guard) a keyed write that answers through reply.json is answered after its transaction commits", async () => {
    const f = keyedContext();
    let sentBeforeCommit: boolean | undefined;
    const ok = route(async (context) => { context.reply.json(204, null); sentBeforeCommit = f.reply.json.mock.calls.length > 0; });
    await receipted(ok, f.context);
    expect(sentBeforeCommit).toBe(false);
    expect(f.outcome()).toEqual({ committed: true, rolledBack: false });
    expect(f.reply.json).toHaveBeenCalledWith(204, null, expect.anything());
    expect(f.writeKeys.complete).toHaveBeenCalledOnce();
  });
});
