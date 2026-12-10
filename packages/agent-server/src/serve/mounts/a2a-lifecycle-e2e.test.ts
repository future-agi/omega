import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOmega, remoteA2aAgent, type JsonValue, type ModelProvider, type RemoteA2aAgentClient } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";

// A2A v1.0.1 §4.1.3 (TaskState), §7.6.1 (in-task authorization: AUTH_REQUIRED with a status message), driven by runs
// the real core runner records behind a real Studio worker, not hand-written rows.
const TOKEN = Buffer.alloc(32, 54).toString("base64url");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

async function serve() {
  const root = await mkdtemp(path.join(tmpdir(), "omega-a2a-lifecycle-e2e-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const core = new URL("../../../../core/dist/index.js", import.meta.url).href;
  await writeFile(path.join(root, "entry.mjs"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep,
      workflowEdge } from ${JSON.stringify(core)};
    export const calendar = defineWorkflow({ id: "calendar", name: "Calendar",
      steps: [inputStep("input"), waitStep("login", { reason: "Sign in to the calendar", config: { authRequired: true } }),
        outputStep("output", { inputFrom: "nodes.login" })],
      edges: [workflowEdge("input", "login"), workflowEdge("login", "output")] });
    export const city = defineWorkflow({ id: "city", name: "City",
      steps: [inputStep("input"), waitStep("ask", { reason: "Which city?" }), outputStep("output", { inputFrom: "nodes.ask" })],
      edges: [workflowEdge("input", "ask"), workflowEdge("ask", "output")] });
    export const plain = defineWorkflow({ id: "plain", name: "Plain",
      steps: [inputStep("input"), waitStep("ask"), outputStep("output", { inputFrom: "nodes.ask" })],
      edges: [workflowEdge("input", "ask"), workflowEdge("ask", "output")] });
    export const gate = defineWorkflow({ id: "gate", name: "Gate",
      steps: [inputStep("input"), approvalStep("gate", { required: true, reason: "Allowed?" }),
        outputStep("output", { inputFrom: "nodes.gate" })],
      edges: [workflowEdge("input", "gate"), workflowEdge("gate", "output")] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "a2a-lifecycle-e2e",
    entries: ["calendar", "city", "plain", "gate"].map((id) => ({ id, kind: "workflow", module: "./entry.mjs", export: id,
      label: id, inputSchema: { type: "string" } }))
  }));
  const handle = await startAgentServer({ projectPath: root, host: "127.0.0.1", port: 0, token: TOKEN,
    storePath: path.join(root, "runs.sqlite") });
  cleanups.push(async () => { await handle.close(); });
  const client = new StudioClient({ baseUrl: handle.url, token: TOKEN });
  const rpc = async (entry: string, method: string, params: unknown) => {
    const response = await fetch(`${handle.url}/a2a/${entry}`, { method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: "lifecycle", method, params }) });
    expect(response.status).toBe(200);
    return (await response.json()) as { result?: any; error?: any };
  };
  const send = async (entry: string) => (await rpc(entry, "SendMessage", {
    message: { role: "ROLE_USER", messageId: `m-${entry}`, parts: [{ text: "hello" }] },
    configuration: { returnImmediately: false } })).result.task;
  return { client, rpc, send };
}

describe("A2A lifecycle states from real core runs", () => {
  it("a wait step with config.authRequired reports AUTH_REQUIRED with a status message, and ListTasks filters it", async () => {
    const f = await serve();
    const task = await f.send("calendar");
    expect(task.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
    expect(task.status.message).toMatchObject({ role: "ROLE_AGENT", parts: [{ text: "Sign in to the calendar" }] });
    expect((await f.rpc("calendar", "GetTask", { id: task.id })).result.status.state).toBe("TASK_STATE_AUTH_REQUIRED");
    const auth = (await f.rpc("calendar", "ListTasks", { status: "TASK_STATE_AUTH_REQUIRED" })).result;
    expect(auth.tasks.map((listed: { id: string }) => listed.id)).toEqual([task.id]);
    expect((await f.rpc("calendar", "ListTasks", { status: "TASK_STATE_INPUT_REQUIRED" })).result.tasks).toEqual([]);
  });

  it("a wait step without authRequired reports INPUT_REQUIRED with its reason as status.message", async () => {
    const f = await serve();
    const task = await f.send("city");
    const question = { role: "ROLE_AGENT", messageId: `${task.id}:input`, parts: [{ text: "Which city?" }] };
    expect(task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(task.status.message).toEqual(question);
    expect((await f.rpc("city", "GetTask", { id: task.id })).result.status.message).toEqual(question);
  });

  it("the default reason text is used when the node sets none", async () => {
    const f = await serve();
    const task = await f.send("plain");
    expect(task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(task.status.message).toEqual({ role: "ROLE_AGENT", messageId: `${task.id}:input`,
      parts: [{ text: "Workflow is waiting for external input." }] });
  });

  it("an Omega remoteA2aAgent answering an Omega wait returns the wait reason as its content", async () => {
    const f = await serve();
    // A thin transport over this server's JSON-RPC endpoint: the request and the answer are the agent's own.
    const client: RemoteA2aAgentClient = { requestV1: async (method, params) => {
      const reply = await f.rpc("city", method, params);
      if (reply.error !== undefined) throw new Error(`A2A error ${String(reply.error.code)}`);
      return reply.result as JsonValue;
    } };
    const unused: ModelProvider = { id: "unused-model", supports: ["text"], async generate() { return { content: "" }; } };
    const app = createOmega({ providers: [unused], agents: [remoteA2aAgent({ id: "city-remote", name: "City", client })] });
    const output = await app.run("city-remote", "hello");
    expect(output.content).toBe("Which city?");
    expect(output.metadata?.remoteA2a).toMatchObject({ state: "TASK_STATE_INPUT_REQUIRED" });
  });

  it("a required approval rejected at the gate reports REJECTED, a terminal state ListTasks filters", async () => {
    const f = await serve();
    const task = await f.send("gate");
    expect(task.status.state).toBe("TASK_STATE_INPUT_REQUIRED");
    expect(task.status).not.toHaveProperty("message");
    const waiting = await f.client.getRun(task.id);
    // Whether the blocking resume answers with the failed run or an error, the stored run is what A2A reads.
    await f.client.resume(task.id, { checkpointId: waiting.lastCheckpointId!, approval: { nodeId: "gate", approved: false, reason: "Not this time" } })
      .catch(() => undefined);
    expect((await f.client.getRun(task.id)).status).toBe("refused");
    expect((await f.rpc("gate", "GetTask", { id: task.id })).result.status.state).toBe("TASK_STATE_REJECTED");
    const rejected = (await f.rpc("gate", "ListTasks", { status: "TASK_STATE_REJECTED" })).result;
    expect(rejected.tasks.map((listed: { id: string }) => listed.id)).toEqual([task.id]);
    expect((await f.rpc("gate", "ListTasks", { status: "TASK_STATE_FAILED" })).result.tasks).toEqual([]);
    const followUp = await f.rpc("gate", "SendMessage", { message: { role: "ROLE_USER", messageId: "again", taskId: task.id,
      parts: [{ text: "again" }] } });
    expect(followUp.error.code).toBe(-32004);
  });
});
