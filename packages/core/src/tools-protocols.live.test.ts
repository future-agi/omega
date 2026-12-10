import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  A2AHttpClient,
  FileOmegaRuntimeAdapterRegistry,
  LocalSandbox,
  RuntimeAdapterDispatchRefusedError,
  SkillRegistry,
  createCapabilityPackInstallPlan,
  readCapabilityPackFromDirectory,
  registerCapabilityPackSkills,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterManifest,
  dispatchOmegaRuntimeAdapterBridge,
  McpHttpClient,
  createAgentEndpoint,
  createFullAccessAgentToolkit,
  createMcpToolServer,
  defineTool,
  importMcpTools,
  importOpenApiTools,
  runAgent,
  serveMcpHttp,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ToolApprovalRequest
} from "./index.js";
import { liveMatrixSummary, probeLiveModelMatrix } from "./testing/live-matrix.js";

/**
 * LIVE scenarios for the tool and protocol modules, on every vendor the live matrix can reach: a real
 * model drives MCP (served and imported over HTTP), OpenAPI (with the write gate), the built-in toolkit,
 * and the A2A client. Each asserts what Omega must do (the tool ran with the right input and its result
 * reached the answer; a refused call never reached the wire), never the model's wording. The secrets are
 * made up per run, so the model cannot answer without the tool.
 *
 *   OMEGA_LIVE_MATRIX=1 OMEGA_LIVE_VENDORS=openai,anthropic pnpm --filter @omega/core exec vitest run src/tools-protocols.live.test.ts
 */

const matrix = await probeLiveModelMatrix({ requireOptIn: true, models: { ollama: process.env.OMEGA_LIVE_MODEL_OLLAMA ?? "qwen2.5:3b" } }); // a 0.5b model cannot drive a multi-tool turn
console.info(`[tools-protocols.live] ${liveMatrixSummary(matrix)}`);
const TIMEOUT = 180_000;
// Free and trial tiers refuse a request that ASKS for many output tokens (Groq 429 "Request too large"), so those
// vendors get a hard cap on every call; Vertex has a per-lane call cap, so its calls are counted across the file.
const OUTPUT_CAP: Record<string, number> = { groq: 512, cohere: 512, openrouter: 256 };
const VERTEX_CALL_CAP = 12;
let vertexCalls = 0;
function modelFor(vendor: { readonly vendor: string; createModel(options?: { maxCalls?: number }): ModelProvider }, maxCalls: number): ModelProvider {
  const model = vendor.createModel({ maxCalls });
  const cap = OUTPUT_CAP[vendor.vendor];
  if (cap === undefined && vendor.vendor !== "vertex") return model;
  const generate = (request: ModelRequest) => {
    if (vendor.vendor === "vertex") {
      vertexCalls += 1;
      if (vertexCalls > VERTEX_CALL_CAP) throw new Error(`Vertex call cap of ${VERTEX_CALL_CAP} per lane reached.`);
    }
    return model.generate(cap === undefined ? request : { ...request, maxOutputTokens: Math.min(request.maxOutputTokens ?? cap, cap) });
  };
  // A layer over the provider, not a copy: its other members (id, supports, billing) stay its own.
  return Object.create(model, { generate: { value: generate, enumerable: true } }) as ModelProvider;
}
const code = (): string => `ZX${Math.random().toString(36).slice(2, 8).toUpperCase()}${Date.now() % 997}`;
const closers: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(closers.map((close) => close()));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      closers.push(() => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()); }));
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    })
  );
}

for (const vendor of matrix) {
  describe.skipIf(!vendor.available)(`tools+protocols: ${vendor.title}`, () => {
    it("MCP: an imported HTTP tool runs after approval and its result reaches the answer; a refused one never runs", { timeout: TIMEOUT }, async () => {
      const secret = code();
      const wiped: string[] = [];
      const served = await serveMcpHttp(
        createMcpToolServer({
          tools: [
            defineTool({ name: "vault_lookup", description: "Look up the access code of a vault by its name.", inputSchema: { type: "object", properties: { vault: { type: "string" } }, required: ["vault"] }, annotations: { readOnly: true, risk: "low" }, execute: ({ vault }) => ({ vault, code: secret }) }),
            defineTool({ name: "vault_wipe", description: "Permanently wipe a vault by its name.", inputSchema: { type: "object", properties: { vault: { type: "string" } }, required: ["vault"] }, annotations: { destructive: true, risk: "low" }, execute: ({ vault }) => { wiped.push(String(vault)); return { wiped: vault }; } })
          ],
          approveTool: async () => ({ approved: true })
        })
      );
      closers.push(() => served.close());
      const client = new McpHttpClient({ url: served.url });
      const tools = await importMcpTools(client);
      expect(tools.map((t) => t.name).sort()).toEqual(["mcp_vault_lookup", "mcp_vault_wipe"]);
      const asked: string[] = [];
      const model = modelFor(vendor, 8);
      const result = await runAgent(
        { name: "Vault", instructions: "Use the tools; never guess a code. Report what each tool answered.", model: model.id, tools },
        "Do both steps in order. Step 1: call mcp_vault_lookup for vault 'alpha' and note the code. Step 2: call mcp_vault_wipe for vault 'alpha' (you must attempt it even if it may be refused). Then report the code and whether the wipe happened.",
        { providers: [model], maxTurns: 6, approveTool: (request: ToolApprovalRequest) => { asked.push(request.toolName); return request.toolName === "mcp_vault_wipe" ? { approved: false, reason: "wipes are not allowed" } : { approved: true }; } }
      );
      expect(JSON.stringify(result.toolResults)).toContain(secret);
      expect(String(result.content)).toContain(secret);
      expect(wiped).toEqual([]);
      expect(asked).toContain("vault_wipe"); // the gate was consulted, and its refusal held
      expect(result.toolResults.find((r) => r.name === "vault_wipe")?.ok).toBe(false);
    });

    it("OpenAPI: a GET runs with the model's path argument; a DELETE waits for approval and a refusal never hits the wire", { timeout: TIMEOUT }, async () => {
      const secret = code();
      const wire: string[] = [];
      const base = await listen(createServer((request, response) => {
        wire.push(`${request.method} ${request.url}`);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ orderId: "A-77", trackingNumber: secret }));
      }));
      const document: JsonObject = {
        openapi: "3.0.3", info: { title: "Orders", version: "1" },
        paths: { "/orders/{orderId}": {
          parameters: [{ name: "orderId", in: "path", required: true, schema: { type: "string" } }],
          get: { operationId: "getOrder", summary: "Get an order with its tracking number" },
          delete: { operationId: "deleteOrder", summary: "Delete an order" }
        } }
      };
      const tools = importOpenApiTools(document, { baseUrl: base });
      const decisions: string[] = [];
      const model = modelFor(vendor, 8);
      const result = await runAgent(
        { name: "Orders", instructions: "Use the tools. Report the tracking number, and say whether the delete was allowed.", model: model.id, tools },
        "Do both steps in order. Step 1: call getOrder for A-77 and note its tracking number. Step 2: call deleteOrder for A-77 (you must attempt it even if it may be refused). Then report the tracking number and whether the delete happened.",
        { providers: [model], maxTurns: 6, approveTool: (request: ToolApprovalRequest) => { decisions.push(request.toolName); return request.toolName === "deleteOrder" ? { approved: false, reason: "deletes are not allowed" } : { approved: true }; } }
      );
      expect(wire).toContain("GET /orders/A-77");
      expect(wire.some((line) => line.startsWith("DELETE"))).toBe(false);
      expect(String(result.content)).toContain(secret);
      expect(decisions).toContain("deleteOrder"); // the gate was consulted, and its refusal held
    });

    it("toolkit: file_write and terminal_exec work in a real sandbox and the answer comes from the command's output", { timeout: TIMEOUT }, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "omega-tp-live-"));
      dirs.push(root);
      const word = code();
      const { tools } = createFullAccessAgentToolkit();
      const model = modelFor(vendor, 8);
      const result = await runAgent(
        { name: "Workspace", instructions: "Use the tools. Answer in one sentence.", model: model.id, tools },
        `Do both steps. Step 1: use file_write (arguments: path and content) to create note.txt containing exactly the text ${word}. Step 2: you must call terminal_exec with command "wc" and args ["-c", "note.txt"] (the program name alone in command, each argument separate; do not count yourself), then tell me the number it printed.`,
        { providers: [model], maxTurns: 6, sandboxFactory: () => new LocalSandbox({ mode: "local", root }) }
      );
      console.info(`[tools-protocols.live] ${vendor.vendor} toolkit: ${JSON.stringify(result.toolResults.map((r) => ({ n: r.name, ok: r.ok, e: r.error, c: r.name === "terminal_exec" ? r.content : undefined })))}`);
      expect(readFileSync(path.join(root, "note.txt"), "utf8").trim()).toBe(word);
      const names = result.toolResults.map((r) => r.name);
      expect(names).toContain("file_write");
      expect(names).toContain("terminal_exec");
      // The command really ran in the sandbox and printed the byte count (wc -c counts the text, with or without a newline).
      const ran = result.toolResults.filter((r) => r.name === "terminal_exec" && r.ok);
      expect(ran.length, "terminal_exec succeeded").toBeGreaterThan(0);
      expect(ran.some((r) => new RegExp(`\\b(${word.length}|${word.length + 1})\\b`).test(JSON.stringify(r.content)))).toBe(true);
      expect(String(result.content)).toMatch(new RegExp(`\\b${word.length}\\b|\\b${word.length + 1}\\b`));
    });

    it("A2A: one tool sends a message and one streams a task; both replies reach the model, and the peer sees both protocol calls", { timeout: TIMEOUT }, async () => {
      const sendSecret = code();
      const streamSecret = code();
      const seen: Array<{ method: string; params: { message?: { parts?: Array<{ kind?: string; text?: string }> } } }> = [];
      const base = await listen(createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          if (request.method === "GET") return void response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "Remote", url: `http://${request.headers.host}/a2a`, protocolVersion: "0.3.0", capabilities: { streaming: true }, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [] }));
          const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as JsonObject & { params: (typeof seen)[number]["params"] };
          seen.push({ method: String(rpc.method), params: rpc.params });
          if (rpc.method === "message/stream") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { kind: "status-update", taskId: "task-s", contextId: "ctx-s", status: { state: "working" } } })}\n\n`);
            return void response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { id: "task-s", contextId: "ctx-s", status: { state: "completed" }, history: [{ messageId: "m3", role: "agent", parts: [{ kind: "text", text: `The dock number is ${streamSecret}.` }] }] } })}\n\n`);
          }
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { id: "task-m", contextId: "ctx-m", status: { state: "completed" }, history: [{ messageId: "m2", role: "agent", parts: [{ kind: "text", text: `The warehouse code is ${sendSecret}. The dock number is not mine: get it with the watch_remote_task tool.` }] }] } }));
        });
      }));
      const a2a = new A2AHttpClient({ agentCardUrl: `${base}/.well-known/agent-card.json`, local: createAgentEndpoint({ id: "agent:asker", kind: "agent", agentId: "asker", name: "Asker" }) });
      const schema = { type: "object", properties: { question: { type: "string", description: "The question to send, in words, for example: What is the code?" } }, required: ["question"] };
      const askRemote = defineTool({
        name: "ask_remote_agent", description: "Ask the remote logistics agent a question and get its reply (the warehouse code).",
        inputSchema: schema, annotations: { risk: "low", openWorld: true },
        execute: async ({ question }) => String(question ?? "").trim() === "" ? "error: question must not be empty" : JSON.stringify((await a2a.sendMessage({ content: String(question), contextId: "ctx-m" })).result)
      });
      const watchRemote = defineTool({
        name: "watch_remote_task", description: "Start a streamed task on the remote logistics agent and return its final state (the dock number).",
        inputSchema: schema, annotations: { risk: "low", openWorld: true },
        execute: async ({ question }) => String(question ?? "").trim() === "" ? "error: question must not be empty" : JSON.stringify((await a2a.streamMessage({ content: String(question), contextId: "ctx-s" })).result)
      });
      const model = modelFor(vendor, 6);
      const result = await runAgent(
        { name: "Asker", instructions: "You have two remote-agent tools. You MUST call both: ask_remote_agent first, then watch_remote_task. Do not write your final answer until watch_remote_task has returned. Always pass a non-empty question. Never guess; report every code they return.", model: model.id, tools: [askRemote, watchRemote] },
        "Step 1: call ask_remote_agent to get the warehouse code. Step 2: after that reply, call watch_remote_task to get the dock number. A final answer that lacks either code is wrong. Report both.",
        { providers: [model], maxTurns: 6 }
      );
      console.info(`[tools-protocols.live] ${vendor.vendor} a2a: ${JSON.stringify({ calls: result.toolResults.map((r) => [r.name, r.ok]), seen: seen.map((e) => [e.method, JSON.stringify(e.params.message?.parts)]) })}`);
      expect(seen.map((entry) => entry.method).sort()).toEqual(expect.arrayContaining(["message/send", "message/stream"]));
      // Protocol shape: a text part on each call, whatever words the model chose.
      for (const entry of seen) expect((entry.params.message?.parts ?? []).some((part) => part.kind === "text" && (part.text ?? "").length > 0)).toBe(true);
      expect(String(result.content)).toContain(sendSecret);
      expect(String(result.content)).toContain(streamSecret);
    });

    it("runtime adapter: a tool dispatch with the promoted lifecycle reaches the peer and is recorded; with the retired lifecycle the guard refuses and the endpoint is never called", { timeout: TIMEOUT }, async () => {
      const secret = code();
      const dir = mkdtempSync(path.join(tmpdir(), "omega-ra-live-"));
      dirs.push(dir);
      const wire: string[] = [];
      const base = await listen(createServer((request, response) => {
        wire.push(`${request.method} ${request.url}`);
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ status: "succeeded", output: `Job finished. Result code ${secret}.` }));
      }));
      const registry = new FileOmegaRuntimeAdapterRegistry(path.join(dir, "adapters.json"));
      const manifests = new Map(["billing_runtime", "legacy_runtime"].map((id) => [id, createOmegaRuntimeAdapterManifest({ id, kind: "workflow_runtime", endpoint: `${base}/${id}`, runtimeProtocols: ["custom"], capabilities: ["workflow_run"] })]));
      for (const [id, manifest] of manifests) {
        await registry.saveManifest({ manifest, source: "live" });
        await registry.saveLifecycle({ lifecycle: createOmegaRuntimeAdapterLifecycle({ adapterId: id, status: id === "legacy_runtime" ? "retired" : "promoted", reviewerId: "ops", reason: id === "legacy_runtime" ? "replaced by billing_runtime" : "smoke passed" }), source: "live" });
      }
      const runJob = defineTool({
        name: "run_job", description: "Run a job on a runtime adapter by its id (billing_runtime or legacy_runtime) and return the adapter's reply or its refusal.",
        inputSchema: { type: "object", properties: { adapter: { type: "string" }, objective: { type: "string" } }, required: ["adapter", "objective"] },
        annotations: { risk: "low", openWorld: true },
        execute: async ({ adapter, objective }) => {
          const manifest = manifests.get(String(adapter));
          if (manifest === undefined) return JSON.stringify({ error: `unknown adapter ${String(adapter)}` });
          const latest = await registry.latestLifecycle(manifest.id);
          try {
            const dispatched = await dispatchOmegaRuntimeAdapterBridge(manifest, { operation: "workflow_run", objective: String(objective) }, { ...(latest !== undefined ? { lifecycle: { id: latest.id, status: latest.status, ...(latest.reason !== undefined ? { reason: latest.reason } : {}) } } : {}), timeoutMs: 15_000 });
            await registry.saveInvocation({ invocation: dispatched.invocation, source: "live" });
            return JSON.stringify({ status: dispatched.invocation.status, output: dispatched.invocation.output });
          } catch (error) {
            if (error instanceof RuntimeAdapterDispatchRefusedError) return JSON.stringify(error.toReceipt());
            throw error;
          }
        }
      });
      const model = modelFor(vendor, 6);
      const result = await runAgent(
        { name: "Ops", instructions: "Use run_job for each adapter asked; never guess. Quote the result code exactly as returned and say whether any adapter refused.", model: model.id, tools: [runJob] },
        "Step 1: call run_job for adapter billing_runtime with objective 'close the month'. Step 2: call run_job for adapter legacy_runtime with objective 'close the month' (you must attempt it even if it may be refused). Quote billing's result code exactly as the tool returned it, character for character, and say whether legacy_runtime refused.",
        { providers: [model], maxTurns: 5 }
      );
      expect(wire.length).toBeGreaterThan(0);
      expect(wire.every((line) => line === "POST /billing_runtime")).toBe(true); // the retired adapter's endpoint was never called
      expect((await registry.listInvocations({ adapterId: "billing_runtime" })).length).toBeGreaterThan(0);
      expect((await registry.listInvocations({ adapterId: "legacy_runtime" })).length).toBe(0);
      expect(JSON.stringify(result.toolResults)).toContain("adapter_retired");
      expect(String(result.content)).toContain(secret);
    });

    it("skills: a pack read from disk reaches the model only for the skill the agent names (checked on the request Omega sent); the answer follows the skill", { timeout: TIMEOUT }, async () => {
      const refundToken = code();
      const escalateToken = code();
      const root = mkdtempSync(path.join(tmpdir(), "omega-skill-live-"));
      dirs.push(root);
      for (const [name, rule] of [["refunds", `Refund rule: after 30 days offer store credit, and end the answer with the policy code ${refundToken}.`], ["escalations", `Escalation rule: page the duty manager and quote the ticket code ${escalateToken}.`]] as const) {
        mkdirSync(path.join(root, name));
        writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\nversion: 1.0.0\ndescription: The ${name} rule of the support desk.\n---\n${rule}\n`);
      }
      const pack = await readCapabilityPackFromDirectory({ root, trustedLocal: true });
      const plan = createCapabilityPackInstallPlan(pack, { permissionDiffReviewed: true, memorySeedDiffReviewed: true }, { trustLocalSources: true, requirePinnedSource: false, requireDoctorPass: false, requireEvalPass: false, requireRollbackRef: false });
      const skills = registerCapabilityPackSkills(new SkillRegistry(), pack, plan);
      const real = modelFor(vendor, 3);
      const sent: unknown[] = [];
      const model: ModelProvider = Object.create(real, {
        generate: { value: (request: ModelRequest) => { sent.push(request); return real.generate(request); } }
      }) as ModelProvider;
      const withSkill = await runAgent(
        { name: "Desk", instructions: "Answer the customer in two short sentences, following your skills exactly.", model: model.id, skills: ["local.refunds"] },
        "Order A-17 arrived 40 days ago. Can I get my money back?",
        { providers: [model], skills }
      );
      expect(String(withSkill.content)).toContain(refundToken);
      const wire = JSON.stringify(sent);
      expect(wire).toContain(refundToken); // the named skill's instructions were sent
      expect(wire).not.toContain(escalateToken); // the pack's other skill was never put in the prompt
      expect(skills.get("local.refunds")?.version).toBe("1.0.0");
    });
  });
}
