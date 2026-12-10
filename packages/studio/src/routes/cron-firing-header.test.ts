// The header that marks a cron firing's run (`x-omega-cron-run: 1`) is read on Studio's own listener, in serve mode only, as
// exactly "1", and only on the routes a firing uses (`/runs`, `/threads/{id}/runs`): a run stream takes its modes from its
// query whatever the header says. The stream fields are accepted only on such a run. Real /studio/v1 routes on a file-backed
// dev store with a scripted function model.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { withStudioToken } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function project(dir: string): StudioProject {
  const model = functionModel({ id: "cron-header-scripted-deterministic", respond: async () => "done" });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const definition = defineWorkflow({
    id: "flow", name: "Flow",
    steps: [inputStep("input"), agentStep("reply", agent({ id: "replier", name: "Replier", model: model.id, instructions: "Reply.", memory: false })), outputStep("final")]
  });
  const workflow: AgentWorkflow = definition.workflow;
  return { name: "cron-header", root: dir, source: "manifest", secretValues: [], entries: [{
    id: "flow", kind: "workflow", label: "flow", source: { module: "./entries/flow.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  }] };
}

async function start(serve: boolean) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-cron-header-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore: store,
    ...(serve ? { identity: { mode: "serve" as const, deployment: null, authHandlers: true } } : {}) });
  cleanups.push(async () => { await server.close(); store.close(); });
  return (pathname: string, body: unknown, headers: Record<string, string>) => decidedFetch(server.url + pathname, withStudioToken(server.token, {
    method: "POST", headers: { "content-type": "application/json", prefer: "respond-async", ...headers }, body: JSON.stringify(body)
  })).then(async (response) => ({ status: response.status, body: await response.json().catch(() => undefined) as Record<string, any> | undefined }));
}

const RUN = { entry: "flow", input: { message: "hi" }, streamMode: ["values"], streamSubgraphs: false, streamResumable: true };

describe("the cron firing header", () => {
  it("lets a firing's run on serve's listener carry the stream fields", async () => {
    const post = await start(true);
    const answer = await post("/studio/v1/runs", RUN, { "x-omega-cron-run": "1" });
    expect(answer.status).toBe(202);
  });

  it.each(["true", "1, 1", "0", ""])("does not take %j as the firing header", async (value) => {
    const post = await start(true);
    const answer = await post("/studio/v1/runs", RUN, { "x-omega-cron-run": value });
    expect(answer.status).toBe(400);
    expect(answer.body?.error).toMatchObject({ code: "invalid_run", details: { field: "streamMode" } });
  });

  it("ignores the header outside serve mode", async () => {
    const post = await start(false);
    const answer = await post("/studio/v1/runs", RUN, { "x-omega-cron-run": "1" });
    expect(answer.status).toBe(400);
    expect(answer.body?.error).toMatchObject({ code: "invalid_run", details: { field: "streamMode" } });
  });

  it.each(["/studio/v1/runs/stream", "/studio/v1/threads/{thread}/runs/stream"])("does not switch %s to cron parsing", async (route) => {
    const post = await start(true);
    const thread = await post("/studio/v1/threads", { entryId: "flow" }, {});
    const answer = await post(route.replace("{thread}", String(thread.body?.id)), RUN, { "x-omega-cron-run": "1" });
    expect(answer.status).toBe(400);
    expect(answer.body?.error).toMatchObject({ code: "invalid_run", details: { field: "streamMode" } });
    expect(answer.body?.error.message).toMatch(/\?streamMode=/);
  });
});
