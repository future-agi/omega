// Assistants on `omega serve`: a deployment's run presets, through the front server with the bearer token, on
// the serve-runtime fixture (a function model that echoes the system prompt and temperature it was given, so a
// run shows which version it ran). Versioned and diffable; an older version activated is a rollback without a
// redeploy; a run names the preset it runs with. And the failure states: a version naming an undeclared field is
// 422 with its path, activating a version of a deleted preset (or one that never existed) is 404, and a queued
// run cancelled before it starts never executes.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readWorkerCounts } from "../../e2e/double-texting-trials.js";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-runtime", import.meta.url));
let dir: string;
let handle: AgentServerHandle;
let client: StudioClient;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-assistants-"));
  const token = mintServeToken();
  handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), env: { ...process.env, OMEGA_DEPLOY_NAME: "assistants", OMEGA_DEPLOY_REVISION: "3" } });
  client = new StudioClient({ baseUrl: handle.url, token });
});
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const answer = (output: unknown) => JSON.stringify(output);

describe("assistants (run presets) on omega serve (function model, deterministic)", () => {
  it("versions, a diff, a run naming its preset, and rollback by activating v1, without a redeploy", async () => {
    const preset = await client.createPreset("assistant", { name: "Ada", config: { instructions: "Persona: Ada." } });
    expect(preset).toMatchObject({ activeVersion: 1, latestVersion: 1 });
    const v1 = await client.run({ entry: "assistant", input: "hi", preset: { id: preset.id } });
    expect(answer(v1.output)).toContain("Persona: Ada. | t=default | hi");
    const v2 = await client.createPresetVersion(preset.id, { config: { instructions: "Persona: Bo.", nodes: { answer: { temperature: 0.2 } } }, note: "Bo" });
    expect(v2).toMatchObject({ activeVersion: 2, latestVersion: 2 });
    const diff = await client.presetDiff(preset.id, 1, 2);
    expect(diff.changes.map((change) => [change.path, change.kind])).toEqual([["$.instructions", "changed"], ["$.nodes", "added"]]);
    const onV2 = await client.run({ entry: "assistant", input: "hi", preset: { id: preset.id } });
    expect(answer(onV2.output)).toContain("Persona: Bo. | t=0.2 | hi");
    expect(onV2.preset).toMatchObject({ id: preset.id, version: 2 });
    // A run may pin a version; the active one is unchanged by it.
    const pinned = await client.run({ entry: "assistant", input: "hi", preset: { id: preset.id, version: 1 } });
    expect(answer(pinned.output)).toContain("Persona: Ada.");
    // Rollback: v1 active again; the next run without a version runs v1. Versions are never rewritten.
    const rolledBack = await client.activatePresetVersion(preset.id, 1);
    expect(rolledBack).toMatchObject({ activeVersion: 1, latestVersion: 2 });
    const after = await client.run({ entry: "assistant", input: "hi", preset: { id: preset.id } });
    expect(answer(after.output)).toContain("Persona: Ada. | t=default | hi");
    expect(after.preset).toMatchObject({ id: preset.id, version: 1 });
    expect((await client.preset(preset.id)).versions.map((version) => version.version)).toEqual([1, 2]);
  });

  it("failure: a version naming an undeclared field is 422 with its path, and the preset is unchanged", async () => {
    const preset = await client.createPreset("assistant", { name: "Tuned", config: { nodes: { answer: { temperature: 0.5 } } } });
    const undeclared = await refusal(client.createPresetVersion(preset.id, { config: { nodes: { answer: { color: "red" } } } }));
    expect([undeclared.status, undeclared.code, undeclared.details?.path]).toEqual([422, "invalid_preset", "$.config.nodes.answer.color"]);
    const outOfRange = await refusal(client.createPresetVersion(preset.id, { config: { nodes: { answer: { temperature: 3 } } } }));
    expect([outOfRange.status, outOfRange.details?.path]).toEqual([422, "$.config.nodes.answer.temperature"]);
    const node = await refusal(client.createPresetVersion(preset.id, { config: { nodes: { input: { temperature: 0.1 } } } }));
    expect([node.status, node.details?.path]).toEqual([422, "$.config.nodes.input"]);
    expect(await client.preset(preset.id)).toMatchObject({ activeVersion: 1, latestVersion: 1 });
  });

  it("failure: activating a version of a deleted preset is 404, as is a version that never existed", async () => {
    const preset = await client.createPreset("assistant", { name: "Gone", config: { instructions: "Persona: Gone." } });
    await client.createPresetVersion(preset.id, { config: { instructions: "Persona: Gone again." } });
    const missingVersion = await refusal(client.activatePresetVersion(preset.id, 9));
    expect(missingVersion.status).toBe(404);
    await client.deletePreset(preset.id);
    const deleted = await refusal(client.activatePresetVersion(preset.id, 1));
    expect([deleted.status, deleted.code]).toEqual([404, "preset_not_found"]);
    const run = await refusal(client.run({ entry: "assistant", input: "hi", preset: { id: preset.id } }));
    expect(run.status).toBe(404);
  });

  it("failure: a queued run cancelled before it starts never executes", async () => {
    await readWorkerCounts(client); // count afresh
    const queued = await client.run({ entry: "hold", input: "later", afterSeconds: 1 }, { background: true });
    expect(queued.status).toBe("queued");
    const cancelled = await client.cancel(queued.id);
    expect(cancelled.status).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const view = await client.getRun(queued.id);
    expect(view.status).toBe("cancelled");
    expect(view.steps).toEqual([]);
    expect(await readWorkerCounts(client)).toMatchObject({ started: 0, maxConcurrent: 0 });
  });
});
