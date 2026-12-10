import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";

const TOKEN = Buffer.alloc(32, 53).toString("base64url");
const DEFAULT_MODEL = "a2a-fixture:default";
const ALTERNATIVE_MODEL = "a2a-fixture:alternative";
const DEFAULT_REPLY = "Reply from the default provider";
const ALTERNATIVE_REPLY = "Reply from the alternative provider";
const RPC_ID = "model-selection-e2e";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

type SendMethod = "SendMessage" | "message/send";

async function serve() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-a2a-model-e2e-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const callsPath = path.join(root, "provider-calls.txt");
  await writeFile(callsPath, "");
  // Same real-worker fixture pattern as inbound-trace.test.ts and the real A2A
  // cases in a2a.test.ts. Only the two model providers are scripted; neither
  // StudioClient, the Studio server, nor the workflow runner is replaced.
  const core = new URL("../../../../core/dist/index.js", import.meta.url).href;
  const testing = new URL("../../../../core/dist/testing.js", import.meta.url).href;
  await writeFile(path.join(root, "entry.mjs"), `
    import { appendFileSync } from "node:fs";
    import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink,
      inputStep, outputStep, workflowEdge } from ${JSON.stringify(core)};
    import { functionModel } from ${JSON.stringify(testing)};
    const provider = (id, reply) => functionModel({ id, respond: () => {
      appendFileSync(${JSON.stringify(callsPath)}, id + "\\n");
      return reply;
    } });
    const defaultProvider = provider(${JSON.stringify(DEFAULT_MODEL)}, ${JSON.stringify(DEFAULT_REPLY)});
    const alternativeProvider = provider(${JSON.stringify(ALTERNATIVE_MODEL)}, ${JSON.stringify(ALTERNATIVE_REPLY)});
    const responder = agent({ id: "responder", name: "Responder", model: defaultProvider.id,
      instructions: "Answer once.", memory: false });
    export const workflow = defineWorkflow({ id: "answer", name: "Answer",
      steps: [inputStep("input"), agentStep("response", responder),
        outputStep("output", { inputFrom: "nodes.response.content" })],
      edges: [workflowEdge("input", "response"), workflowEdge("response", "output")] });
    export const app = createOmega({ providers: [defaultProvider, alternativeProvider],
      trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "a2a-model-e2e",
    entries: [{ id: "answer", kind: "workflow", module: "./entry.mjs", export: "workflow",
      label: "Answer", inputSchema: { type: "string" } }]
  }));
  // All HTTP stays on loopback; functionModel and the in-memory trace sink need
  // no provider credentials, external service, or trace collector.
  const handle = await startAgentServer({
    projectPath: root, host: "127.0.0.1", port: 0, token: TOKEN,
    storePath: path.join(root, "runs.sqlite")
  });
  const close = async () => { await handle.close(); };
  cleanups.push(close);
  expect(handle.worker.info()).toMatchObject({ state: "ready" });
  const client = new StudioClient({ baseUrl: handle.url, token: TOKEN });
  const rpc = (method: string, params: unknown) => fetch(`${handle.url}/a2a/answer`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: RPC_ID, method, params })
  });
  const send = (method: SendMethod, model?: string) => rpc(method, {
    message: method === "SendMessage"
      ? { role: "ROLE_USER", messageId: "question", parts: [{ text: "hello" }] }
      : { kind: "message", role: "user", messageId: "question", parts: [{ kind: "text", text: "hello" }] },
    configuration: {
      ...(method === "SendMessage" ? { returnImmediately: false } : { blocking: true }),
      ...(model === undefined ? {} : { "omega.model": model })
    }
  });
  // Read the worker's actual provider invocations, not a parent-side mock that
  // the child process could never call. Seeded above so a missing log fails.
  const calls = async () => (await readFile(callsPath, "utf8")).split("\n").filter(Boolean);
  return { client, rpc, send, calls, close };
}

async function completed(
  f: Awaited<ReturnType<typeof serve>>, method: SendMethod, response: Response, reply: string
) {
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(body).toMatchObject({ jsonrpc: "2.0", id: RPC_ID });
  expect(body).not.toHaveProperty("error");
  const task = method === "SendMessage" ? body.result.task : body.result;
  expect(task).toMatchObject({
    id: expect.any(String), contextId: expect.any(String),
    status: { state: method === "SendMessage" ? "TASK_STATE_COMPLETED" : "completed" },
    artifacts: [{ parts: [{ text: reply }] }]
  });
  const stored = await f.client.getRun(task.id);
  expect(stored).toMatchObject({ id: task.id, entryId: "answer", threadId: task.contextId,
    status: "succeeded", output: reply });
  expect((await f.client.listRuns()).runs.map((run) => run.id)).toEqual([task.id]);
  const fetched = await f.rpc(method === "SendMessage" ? "GetTask" : "tasks/get", { id: task.id });
  expect(fetched.status).toBe(200);
  expect(await fetched.json()).toEqual({ jsonrpc: "2.0", id: RPC_ID, result: task });
  return stored;
}

describe.each(["SendMessage", "message/send"] as const)("A2A %s model selection through real Studio", (method) => {
  it("executes the registered alternative and stores the requested/effective run model", async () => {
    const f = await serve();
    const stored = await completed(f, method, await f.send(method, ALTERNATIVE_MODEL), ALTERNATIVE_REPLY);
    expect(stored.model).toEqual({ requested: ALTERNATIVE_MODEL, effective: ALTERNATIVE_MODEL, source: "run" });
    expect(await f.calls()).toEqual([ALTERNATIVE_MODEL]);
  });

  it("refuses an unknown model with typed JSON-RPC data and creates no run or provider call", async () => {
    const f = await serve();
    expect((await f.client.listRuns()).runs).toEqual([]);
    expect(await f.calls()).toEqual([]);
    const response = await f.send(method, "missing:model");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    // A2A 1.0 §9.5: the v1 method carries an ErrorInfo array; message/send keeps the object data.
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: RPC_ID, error: {
      code: -32000, message: "Model selection failed",
      data: method === "SendMessage"
        ? [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_UNKNOWN", domain: "omega.futureagi.com",
          metadata: { model: "missing:model" } }]
        : { code: "model_unknown", model: "missing:model" }
    } });
    expect((await f.client.listRuns()).runs).toEqual([]);
    // Finish any worker activity before asserting the negative call count.
    await f.close();
    expect(await f.calls()).toEqual([]);
  });

  it("CONTROL: omitting omega.model executes the entry's default provider", async () => {
    const f = await serve();
    const stored = await completed(f, method, await f.send(method), DEFAULT_REPLY);
    expect(stored.model).toMatchObject({ effective: DEFAULT_MODEL, source: "agent" });
    expect(await f.calls()).toEqual([DEFAULT_MODEL]);
  });
});
