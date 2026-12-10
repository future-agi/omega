// Regression specification for studio-webhook-01, through the real in-process Studio routes.
// The proposed optional runEventsDisabledReason seam must carry serve's parsed configuration state;
// reading process.env here would confuse an unconfigured server with one disabled by its revision.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore, type StudioRunEventsOptions } from "../store/dev-store.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const WEBHOOK = "https://hooks.example.com/omega/run-done";
const REVISION_REFUSAL = "Run webhooks are off: OMEGA_DEPLOY_REVISION is missing or invalid, so run events are disabled. Set it, or send webhook null.";
const GENERAL_REFUSAL = "Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null.";
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }],
  edges: [{ id: "e", source: "input", target: "final" }]
};
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(runEventsDisabledReason?: "invalid_revision", runEvents?: StudioRunEventsOptions) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-webhook-revision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), ...(runEvents === undefined ? {} : { runEvents }) });
  cleanups.push(() => devStore.close());
  const project: StudioProject = {
    name: "webhook-revision", root: dir, source: "manifest", secretValues: [],
    entries: [{
      id: "echo", kind: "workflow", label: "echo", source: { module: "./echo.ts", export: "workflow" },
      body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } }
    }]
  };
  // Keep this variable so the regression also compiles on the base without the optional seam.
  // On that base, the revision-specific cases should fail because the option is ignored.
  const options = {
    project, devStore, identity: { mode: "serve" as const, deployment: null, authHandlers: false },
    ...(runEventsDisabledReason === undefined ? {} : { runEventsDisabledReason })
  };
  const server = await startStudioServer(options);
  cleanups.push(() => server.close());
  return { client: new StudioClient({ baseUrl: server.url, token: server.token, fetch: decidedFetch }), devStore };
}

describe("webhook refusal identifies the disabled run-events cause", () => {
  it.each(["stateless", "thread"] as const)("%s run names a missing or invalid revision and starts nothing", async (mode) => {
    const { client, devStore } = await start("invalid_revision");
    const thread = mode === "thread" ? await client.createThread({ entryId: "echo" }) : undefined;
    const request = { input: "hi", webhook: WEBHOOK };
    const result = thread === undefined ? client.run({ entry: "echo", ...request }) : client.runOnThread(thread.id, request);
    await expect(result).rejects.toMatchObject({ status: 400, code: "webhook_unavailable", message: REVISION_REFUSAL });
    expect((await client.listRuns()).runs).toHaveLength(0);
    expect(devStore.notices.enabled).toBe(false);
  });

  it.each(["stateless", "thread"] as const)("%s run keeps the existing message when webhooks are not configured", async (mode) => {
    const { client } = await start();
    const thread = mode === "thread" ? await client.createThread({ entryId: "echo" }) : undefined;
    const request = { input: "hi", webhook: WEBHOOK };
    const result = thread === undefined ? client.run({ entry: "echo", ...request }) : client.runOnThread(thread.id, request);
    await expect(result).rejects.toMatchObject({ status: 400, code: "webhook_unavailable", message: GENERAL_REFUSAL });
    expect((await client.listRuns()).runs).toHaveLength(0);
  });

  it.each(["stateless", "thread"] as const)("%s run accepts webhook null without enabling notices when the revision is invalid", async (mode) => {
    const { client, devStore } = await start("invalid_revision");
    const thread = mode === "thread" ? await client.createThread({ entryId: "echo" }) : undefined;
    const request = { input: "hi", webhook: null };
    const run = await (thread === undefined ? client.run({ entry: "echo", ...request }) : client.runOnThread(thread.id, request));
    expect(run.status).toBe("succeeded");
    expect(devStore.notices.enabled).toBe(false);
    expect(devStore.notices.forRun(run.id)).toHaveLength(0);
  });

  it("does not override enabled notices with a disabled-reason hint", async () => {
    const { client, devStore } = await start("invalid_revision", { environment: "production", revision: 1 });
    const run = await client.run({ entry: "echo", input: "hi", webhook: WEBHOOK });
    expect(run.status).toBe("succeeded");
    expect(devStore.notices.enabled).toBe(true);
    expect(devStore.notices.forRun(run.id)).toHaveLength(1);
  });
});
