import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mintServeToken, startAgentServer, type AgentServerHandle } from "@omega/agent-server";

type Reply = { status: number; headers: Headers; body: Record<string, any> };

// Start a loopback `omega serve` on a project of three entries, call the run API with plain `fetch`
// and return what each call answered. No model key and no network: `k` echoes its input, `wait` is
// a workflow whose tool waits for the cancel, and `helper` is an agent whose model call waits.
export async function main() {
  await mkdir(".omega", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "docs-run-api-"));
  let server: AgentServerHandle | undefined;
  try {
    await writeFile(join(root, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "k", kind: "workflow", module: "./entries.mjs", export: "k" },
      { id: "wait", kind: "workflow", module: "./entries.mjs", export: "wait" },
      { id: "helper", kind: "agent", module: "./entries.mjs", export: "helper" }
    ] }));
    await writeFile(join(root, "entries.mjs"), `
import { agent, createOmega, defineWorkflow, echoModel, InMemoryTraceSink, inputStep, outputStep, tool, toolStep } from "@omega/core";
import { setTimeout as sleep } from "node:timers/promises";
const pause = tool({ name: "pause", description: "Wait until cancelled.", inputSchema: {},
  execute: async (_args, { signal }) => { await sleep(30000, undefined, { signal }); return "finished"; } });
export const k = { id: "k", name: "K", nodes: [{ id: "input", kind: "input" }], edges: [] };
export const wait = defineWorkflow({ id: "wait", name: "wait",
  steps: [inputStep("input"), toolStep("work", pause, { arguments: {} }), outputStep("final")] });
const slow = (() => { const base = echoModel("slow");
  return { ...base, generate: async (request) => { await sleep(30000, undefined, { signal: request.signal }); return base.generate(request); } }; })();
export const helper = agent({ name: "helper", instructions: "Answer.", model: "slow" });
export const app = createOmega({ trace: new InMemoryTraceSink(), providers: [slow], agents: [helper] });
`);
    const token = mintServeToken();
    server = await startAgentServer({ projectPath: root, storePath: join(root, "runs.sqlite"), host: "127.0.0.1", port: 0, token, graceMs: 0 });
    const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}, auth = true): Promise<Reply> => {
      const response = await fetch(server!.url + route, { method, signal: AbortSignal.timeout(20_000),
        headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
      return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
    };
    const start = (entry: string) => call("POST", "/studio/v1/runs", { entry, input: "go" }, { prefer: "respond-async" });
    const running = async (id: string) => {
      for (let i = 0; i < 400; i++) {
        const view = await call("GET", `/studio/v1/runs/${id}`);
        if (view.body.status === "running" && view.body.steps.length > 0 && view.body.checkpoints.length > 0) return;
        await sleep(25);
      }
      throw new Error("run did not start");
    };
    const sync = await call("POST", "/studio/v1/runs", { entry: "k", input: "hello" });
    const async_ = await call("POST", "/studio/v1/runs", { entry: "k", input: "hello" }, { prefer: "respond-async" });
    const errors = {
      noInput: await call("POST", "/studio/v1/runs", { entry: "k" }),
      unknownEntry: await call("POST", "/studio/v1/runs", { entry: "nope", input: 1 }),
      unknownField: await call("POST", "/studio/v1/runs", { entry: "k", input: 1, bogus: 1 }),
      notJson: await call("POST", "/studio/v1/runs", "not json"),
      noToken: await call("POST", "/studio/v1/runs", { entry: "k", input: 1 }, {}, false),
      badOrigin: await call("POST", "/studio/v1/runs", { entry: "k", input: 1 }, { origin: "http://evil.example" })
    };
    const cancelled: Record<string, Reply> = {};
    for (const entry of ["wait", "helper"]) {
      const run = await start(entry);
      await running(run.body.id);
      cancelled[entry] = await call("POST", `/studio/v1/runs/${run.body.id}/cancel`);
    }
    const again = await call("POST", `/studio/v1/runs/${cancelled.wait!.body.id}/cancel`);
    const ended = await call("POST", `/studio/v1/runs/${sync.body.id}/cancel`);
    const missing = await call("POST", "/studio/v1/runs/nope/cancel");
    const badAction = await call("POST", "/studio/v1/runs/nope/cancel?action=x");
    const noWait = await start("wait");
    await running(noWait.body.id);
    const waitFalse = await call("POST", `/studio/v1/runs/${noWait.body.id}/cancel?wait=false`);
    const rolled = await start("helper");
    await running(rolled.body.id);
    const rollback = await call("POST", `/studio/v1/runs/${rolled.body.id}/cancel?action=rollback`);
    const afterRollback = await call("GET", `/studio/v1/runs/${rolled.body.id}`);
    const openapi = await call("GET", "/studio/v1/openapi.json", undefined, {}, false);
    const openapiBadOrigin = await call("GET", "/studio/v1/openapi.json", undefined, { origin: "http://evil.example" }, false);
    return { sync, async: async_, errors, cancelled, again, ended, missing, badAction, waitFalse, rollback, afterRollback, openapi, openapiBadOrigin };
  } finally {
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
}
