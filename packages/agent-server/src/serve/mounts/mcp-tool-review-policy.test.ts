import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioInterrupt } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startFrontServer, type FrontServerOptions } from "../front-server.js";
import { mcpMount } from "./mcp.js";
import { toolQuestion } from "./mcp-tool-review.js";

const TOKEN = Buffer.alloc(32, 53).toString("base64url");
const REVISION = "2026-07-28";
const CALL = { name: "review", arguments: { input: "Review the record." }, _meta: {
  "io.modelcontextprotocol/protocolVersion": REVISION,
  "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
} };
const INTERRUPT: StudioInterrupt = {
  id: "interrupt-1", runId: "run-1", threadId: null, entryId: "review", workflowId: "review", kind: "tool", nodeId: "assist",
  label: "record", key: "approval-1", checkpointId: "checkpoint-1", reason: "Review the record.",
  input: { amount: 21, note: "draft" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "record", callId: "call-1", risk: null, tag: null, inputSchema: null },
  decisions: ["edit", "reject"], allowedDecisions: ["edit", "reject"], status: "pending",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", expiresAt: null, resolution: null,
};
const EDITED = { amount: 22, note: "draft" };
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("uses the explicit tool policy instead of the legacy decision list", () => {
  const form = toolQuestion({ ...INTERRUPT, decisions: ["approve", "reject", "respond"] });
  expect(form?.requestedSchema.properties).toMatchObject({ decision: { enum: ["edit", "reject"] },
    args: { default: '{"amount":21,"note":"draft"}' } });
});

it("presents an explicit policy with affirmative actions but no reject", () => {
  const form = toolQuestion({ ...INTERRUPT, decisions: ["approve", "edit"], allowedDecisions: ["approve", "edit"] });
  expect(form?.requestedSchema.properties).toMatchObject({ decision: { enum: ["approve", "edit"] } });
});

it("does not offer edits on a remote MCP tool even when its policy lists edit", () => {
  const form = toolQuestion({ ...INTERRUPT, remoteMcp: true, decisions: ["approve", "reject"], allowedDecisions: ["approve", "edit", "reject"] });
  expect(form?.requestedSchema.properties).toMatchObject({ decision: { enum: ["approve", "reject"] } });
  expect(form?.requestedSchema.properties).not.toHaveProperty("args");
});

async function issued(firstFailure: 422 | 502, options: { code?: string; durable?: boolean; parallel?: boolean; receiptId?: string } = {}) {
  const writes: unknown[] = [];
  const interrupts = options.parallel ? [INTERRUPT, { ...INTERRUPT, id: "interrupt-2", tool: { ...INTERRUPT.tool!, callId: "call-2" } }] : [INTERRUPT];
  let path: string | undefined;
  if (options.durable) {
    const directory = mkdtempSync(join(tmpdir(), "mcp-tool-review-policy-"));
    cleanups.push(async () => { rmSync(directory, { recursive: true, force: true }); });
    path = join(directory, "continuations.sqlite");
  }
  let complete = false;
  const upstream = createServer((req, res) => {
    void (async () => {
      const send = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      let body = "";
      for await (const chunk of req) body += String(chunk);
      if (req.url === "/studio/v1/entries/review") return send(200, { id: "review", status: "ready", runnable: true });
      if (req.url === "/studio/v1/runs") return send(202, { id: "run-1", status: "running" });
      if (req.url === "/studio/v1/runs/run-1" || req.url === "/studio/v1/runs/run-1/join") {
        return send(200, { id: "run-1", entryId: "review", ...(complete ? { status: "succeeded", output: "recorded" } : { status: "waiting" }) });
      }
      if (req.url === "/studio/v1/interrupts?status=pending&runId=run-1") return send(200, { interrupts });
      if (req.method === "POST" && interrupts.some(({ id }) => req.url === `/studio/v1/interrupts/${id}/resolve`)) {
        const resolution = JSON.parse(body);
        writes.push(resolution);
        if (resolution.edits?.amount !== EDITED.amount) return send(firstFailure, { error: {
          code: options.code ?? (firstFailure === 422 ? "invalid_decision" : "upstream_error"), message: "Fixture refusal",
          ...(options.receiptId === undefined ? {} : { details: { receiptId: options.receiptId } }),
        } });
        complete = true;
        return send(202, {});
      }
      send(404, { error: { code: "not_found", message: "No fixture route" } });
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
  const start = () => startFrontServer({ host: "127.0.0.1", port: 0,
    tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: TOKEN },
    studioPage: false, draining: () => false, health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
    origins: { decide: () => ({ kind: "same" }) } as unknown as FrontServerOptions["origins"], mounts: [mcpMount],
    ...(path === undefined ? {} : { mcpContinuationPath: path }) });
  let front = await start();
  cleanups.push(() => front.close(100));
  const post = (params: object) => fetch(`http://127.0.0.1:${front.port}/mcp`, { method: "POST", headers: {
    authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "MCP-Protocol-Version": REVISION,
    "Mcp-Method": "tools/call", "Mcp-Name": CALL.name,
  }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }) });
  const response = await post(CALL);
  expect(response.status).toBe(200);
  const { result } = await response.json();
  expect(result.resultType).toBe("input_required");
  const keys = Object.keys(result.inputRequests);
  expect(keys).toHaveLength(interrupts.length);
  const edit = (args: string) => post({ ...CALL, requestState: result.requestState,
    inputResponses: Object.fromEntries(keys.map((key, index) => [key, { action: "accept", content: {
      decision: "edit", args: index === 0 && options.parallel ? JSON.stringify(EDITED) : args,
    } }])) });
  const reopen = async () => { await front.close(100); front = await start(); };
  return { writes, edit, reopen };
}

it("refuses equivalent JSON before claiming a round that requires a changed edit", async () => {
  const f = await issued(422);
  const refused = await f.edit('{ "note": "draft", "amount": 21.0 }');
  expect(refused.status).toBe(400);
  expect.soft(await refused.json()).toMatchObject({ error: { message: "Form content does not match requestedSchema" } });
  expect.soft(f.writes).toEqual([]);
  expect((await f.edit(JSON.stringify(EDITED))).status).toBe(200);
  expect(f.writes).toEqual([{ decision: "approve", edits: EDITED }]);
});

it("allows a corrected answer on the same round after Studio rejects the decision", async () => {
  const f = await issued(422);
  const refused = await f.edit('{"amount":23,"note":"draft"}');
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { message: "Invalid or expired requestState" } });
  expect(f.writes).toHaveLength(1);
  expect((await f.edit(JSON.stringify(EDITED))).status).toBe(200);
  expect(f.writes).toEqual([
    { decision: "approve", edits: { amount: 23, note: "draft" } }, { decision: "approve", edits: EDITED },
  ]);
});

it("allows a correction after reopening a durable round refused for invalid tool arguments", async () => {
  const f = await issued(422, { durable: true, code: "invalid_tool_arguments" });
  const refused = await f.edit('{"amount":23,"note":"draft"}');
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ error: { message: "Invalid or expired requestState" } });
  expect(f.writes).toHaveLength(1);
  await f.reopen();
  const corrected = await f.edit(JSON.stringify(EDITED));
  expect(corrected.status).toBe(200);
  expect(await corrected.json()).toMatchObject({ result: { isError: false } });
  expect(f.writes).toEqual([
    { decision: "approve", edits: { amount: 23, note: "draft" } }, { decision: "approve", edits: EDITED },
  ]);
});

it.each([
  { status: 502, code: "upstream_error", receiptId: undefined },
  { status: 422, code: "another_error", receiptId: undefined },
  { status: 422, code: "invalid_decision", receiptId: "recorded-decision" },
] as const)(
  "does not retry a tool decision after $status $code", async ({ status, code, receiptId }) => {
    const f = await issued(status, { code, ...(receiptId === undefined ? {} : { receiptId }) });
    expect((await f.edit('{"amount":23,"note":"draft"}')).status).toBe(400);
    expect((await f.edit(JSON.stringify(EDITED))).status).toBe(400);
    expect(f.writes).toHaveLength(1);
  },
);

it("does not reopen a round whose earlier tool decision was accepted before a later refusal", async () => {
  const f = await issued(422, { parallel: true });
  expect((await f.edit('{"amount":23,"note":"draft"}')).status).toBe(400);
  expect((await f.edit(JSON.stringify(EDITED))).status).toBe(400);
  expect(f.writes).toEqual([
    { decision: "approve", edits: EDITED }, { decision: "approve", edits: { amount: 23, note: "draft" } },
  ]);
});
