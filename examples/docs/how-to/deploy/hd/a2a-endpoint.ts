import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mintServeToken, startAgentServer, type AgentServerHandle } from "@omega/agent-server";

type Artifact = { artifactId: string; parts: Array<{ kind?: string; text: string }> };
type Task = { kind?: string; id: string; contextId: string; status: { state: string }; artifacts?: Artifact[] };
type Rpc<T> = { jsonrpc: "2.0"; id: string | number; result: T };
type StreamResult = {
  task?: Task;
  statusUpdate?: { taskId: string; contextId: string; status: { state: string } };
  artifactUpdate?: { taskId: string; contextId: string; artifact: Artifact; append: boolean; lastChunk: boolean };
};
const terminal = (state: string | undefined) =>
  ["TASK_STATE_COMPLETED", "TASK_STATE_FAILED", "TASK_STATE_CANCELED"].includes(state ?? "");

// Parse complete data frames across arbitrary transport chunks, never treating EOF as success.
async function collect(response: Response, onTask: () => Promise<void>) {
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body)
    throw new Error("Expected a successful SSE response");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  const frames: Rpc<StreamResult>[] = [];
  let pending = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error("A2A stream ended before a terminal task status");
      pending += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) >= 0) {
        const block = pending.slice(0, boundary); pending = pending.slice(boundary + 2);
        const data = block.split("\n").filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const frame = JSON.parse(data) as Rpc<StreamResult> & { error?: unknown };
        if (frame.error || !frame.result) throw new Error("A2A stream returned a JSON-RPC error");
        frames.push(frame);
        if (frame.result.task) await onTask();
        if (terminal(frame.result.statusUpdate?.status.state ?? frame.result.task?.status.state)) return frames;
      }
    }
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}

export async function main() {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-a2a-"));
  let server: AgentServerHandle | undefined;
  try {
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entry.mjs", export: "workflow", label: "Greet" }
    ] }));
    // Keyless local model. File gates coordinate with the worker without timing-dependent sleeps.
    // This trusted project module runs in the worker; it is not sandboxed.
    await writeFile(join(root, "entry.mjs"), `
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const model = functionModel({ id: "docs-a2a", respond: async (request) => {
  const text = [...request.messages].reverse().find((message) => message.role === "user")?.content;
  if (typeof text !== "string") throw new Error("Expected text input");
  if (text === "stream" || text === "cancel" || text === "subscribe") {
    const deadline = Date.now() + 45_000;
    while (!existsSync(new URL("./" + text + ".ready", import.meta.url))) {
      if (Date.now() >= deadline) throw new Error("Local model gate timed out");
      await delay(10, undefined, { signal: request.signal });
    }
  }
  return "Hello, " + text;
} });
const greeter = agent({ id: "greeter", name: "Greeter", model: model.id, instructions: "Greet the input.", memory: false });
export const workflow = defineWorkflow({ id: "greet", name: "Greet", steps: [
  inputStep("input"), agentStep("greeter", greeter), outputStep("final", { inputFrom: "nodes.greeter.content" })
] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`);
    const token = mintServeToken();
    server = await startAgentServer({ projectPath: root, storePath: join(root, "runs.sqlite"),
      host: "127.0.0.1", port: 0, token, env: {} });
    const endpoint = `${server.url}/a2a/greet`;
    const post = (id: string | number, method: string, params: unknown, accept = "application/json") =>
      fetch(endpoint, { method: "POST", headers: { authorization: `Bearer ${token}`,
        "content-type": "application/json", accept }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(65_000) });
    const rpc = async <T>(id: string | number, method: string, params: unknown) => {
      const response = await post(id, method, params);
      const body = await response.json() as Rpc<T> & { error?: unknown };
      if (!response.ok || body.error || !("result" in body)) throw new Error(`${method} failed`);
      return { status: response.status, body };
    };
    const message = (text: string) => ({ role: "ROLE_USER", messageId: `message-${text}`, parts: [{ text }] });
    // v1 method names; SendMessage blocks by default and wraps its task in result.task.
    const sent = await rpc<{ task: Task }>(0, "SendMessage", { message: message("Ada") });
    const read = await rpc<Task>("read", "GetTask", { id: sent.body.result.task.id });
    // Lifecycle/final-output SSE, not token streaming.
    const response = await post("stream", "SendStreamingMessage", { message: message("stream") }, "text/event-stream");
    const frames = await collect(response, () => writeFile(join(root, "stream.ready"), ""));
    const stream = { status: response.status, contentType: response.headers.get("content-type"),
      cacheControl: response.headers.get("cache-control"), frames };
    // Hold this run so completion cannot race cancellation. GetTask and CancelTask return result directly.
    const started = await rpc<{ task: Task }>("start-cancel", "SendMessage", {
      message: message("cancel"), configuration: { returnImmediately: true }
    });
    const params = { id: started.body.result.task.id };
    const canceled = await rpc<Task>("cancel", "CancelTask", params);
    const canceledRead = await rpc<Task>("read-cancel", "GetTask", params);
    // Reconnect by id to an existing RUNNING task (v1 WORKING), not a new message or a replay cursor.
    const subscribeStarted = await rpc<{ task: Task }>("start-subscribe", "SendMessage", {
      message: message("subscribe"), configuration: { returnImmediately: true }
    });
    const subscribeParams = { id: subscribeStarted.body.result.task.id }, deadline = Date.now() + 45_000;
    let running = await rpc<Task>("read-subscribe", "GetTask", subscribeParams);
    while (running.body.result.status.state !== "TASK_STATE_WORKING") {
      if (running.body.result.status.state !== "TASK_STATE_SUBMITTED" || Date.now() >= deadline)
        throw new Error("Subscription task did not reach WORKING");
      await new Promise((resolve) => setTimeout(resolve, 10));
      running = await rpc<Task>("read-subscribe", "GetTask", subscribeParams);
    }
    // SSE snapshots re-read task state; the server's 60 s deadline also applies to subscriptions.
    const reconnect = await post("subscribe", "SubscribeToTask", subscribeParams, "text/event-stream");
    const subscriptionFrames = await collect(reconnect, () => writeFile(join(root, "subscribe.ready"), ""));
    const subscription = { started: subscribeStarted, running, status: reconnect.status,
      contentType: reconnect.headers.get("content-type"), cacheControl: reconnect.headers.get("cache-control"),
      frames: subscriptionFrames };
    return { sent, read, stream, started, canceled, canceledRead, subscription };
  } finally {
    // Release any held fixture work on failure before closing the real server and deleting its project.
    try {
      await Promise.all(["stream", "cancel", "subscribe"].map((name) => writeFile(join(root, `${name}.ready`), "")));
    } finally {
      try { await server?.close(); }
      finally { await rm(root, { recursive: true, force: true }); }
    }
  }
}

if (process.argv[1] === import.meta.filename) await main();
