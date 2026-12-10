import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";

const token = Buffer.alloc(32, 25).toString("base64url");
const revision = "2026-07-28";
const call = { name: "review", arguments: { input: { amount: 21 } }, _meta: {
  "io.modelcontextprotocol/protocolVersion": revision,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } }
} };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function waiting({ runId = "run-a", checkpointId = "checkpoint-a", binding = `approval:v1:${"a".repeat(64)}`, amount = 21 } = {}) {
  return { id: runId, entryId: "review", status: "waiting", lastCheckpointId: checkpointId,
    checkpoints: [{ id: checkpointId, phase: "waiting", nextNodeIds: ["gate"] }],
    approvals: [{ id: binding, runId, checkpointId, nodeId: "gate", approvalId: "release", input: { amount } }] };
}

async function fixture(first = waiting()) {
  const state = { run: first as Record<string, unknown> };
  const writes: unknown[] = [];
  const execute = vi.fn();
  const upstream = createServer((req, res) => {
    void (async () => {
      let body = "";
      for await (const chunk of req) body += String(chunk);
      const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.url === "/studio/v1/entries/review") return send(200, { id: "review", status: "ready", runnable: true });
      if (req.url === "/studio/v1/runs") return send(202, { id: first.id, status: "running" });
      if (req.url === `/studio/v1/runs/${first.id}` || req.url === `/studio/v1/runs/${first.id}/join`) return send(200, state.run);
      if (req.url === `/studio/v1/runs/${first.id}/resume` && req.method === "POST") {
        writes.push(JSON.parse(body));
        execute();
        state.run = { id: first.id, entryId: "review", status: "succeeded", output: "recorded" };
        return send(202, { id: first.id, status: "running" });
      }
      send(404, { error: { code: "not_found", message: "no route" } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const front = await startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(token).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token },
    studioPage: false, draining: () => false,
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"], mounts: [mcpMount] });
  cleanups.push(() => front.close(100));
  const post = (params: Record<string, unknown>) => fetch(`http://127.0.0.1:${front.port}/mcp`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json",
      "MCP-Protocol-Version": revision, "Mcp-Method": "tools/call", "Mcp-Name": "review" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })
  });
  const form = await post(call);
  expect(form.status).toBe(200);
  const { result } = await form.json();
  expect(result.resultType).toBe("input_required");
  const [key] = Object.keys(result.inputRequests);
  const submit = (approved = true) => post({ ...call, requestState: result.requestState, inputResponses: { [key!]: { action: "accept", content: { approved } } } });
  const refuse = async () => {
    const response = await submit();
    expect.soft(response.status).toBe(400);
    expect.soft(response.headers.get("studio-receipt-id")).toBeNull();
    expect.soft(writes).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  };
  return { state, submit, refuse, writes, execute, refresh: () => post({ ...call, requestState: result.requestState }) };
}

it.each([
  { variant: "other run", updated: { runId: "run-b" } },
  { variant: "later checkpoint", updated: { checkpointId: "checkpoint-b" } },
  { variant: "changed review arguments", updated: { binding: `approval:v1:${"b".repeat(64)}`, amount: 999 } }
])("refuses a form continuation with $variant", async ({ updated }) => {
  const f = await fixture();
  f.state.run = waiting(updated);
  await f.refuse();
});

it("refuses changed review arguments if the upstream provides only a legacy approval alias", async () => {
  const f = await fixture(waiting({ binding: "run-a:release" }));
  f.state.run = waiting({ binding: "run-a:release", amount: 999 });
  expect((await f.refresh()).status).toBe(400);
  await f.refuse();
});

it("continues a legacy review whose identity and arguments match the presented form", async () => {
  const f = await fixture(waiting({ binding: "run-a:release" }));
  expect((await f.refresh()).status).toBe(200);
  expect((await f.submit()).status).toBe(200);
  expect(f.writes).toEqual([{ checkpointId: "checkpoint-a", approval: { nodeId: "gate", approved: true } }]);
  expect(f.execute).toHaveBeenCalledTimes(1);
});

it("returns a recorded outcome for exact retransmission without sending another Studio decision", async () => {
  const f = await fixture();
  const decided = await f.submit();
  expect(decided.status).toBe(200);
  const original = await decided.json();
  const copy = await f.submit();
  expect(copy.status).toBe(200);
  expect(await copy.json()).toEqual(original);
  expect(copy.headers.get("studio-receipt-id")).toBeNull();
  expect((await f.submit(false)).status).toBe(400);
  expect(f.writes).toEqual([{ checkpointId: "checkpoint-a", metadata: { workflowApprovals: { [`approval:v1:${"a".repeat(64)}`]: true } } }]);
  expect(f.execute).toHaveBeenCalledTimes(1);
});
