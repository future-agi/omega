// Run presets over the real HTTP routes, in one process, on the Studio fixture project's `support` agent:
// the real runner (through the module's own app.runWorkflow), Studio's SQLite dev store and the
// browser-safe client. The only fake is the model: `support` uses a function model (scripted,
// deterministic) that ASSERTS the system prompt it is sent (the source instructions or a preset's
// `Persona: <Name>. …`, anything else fails the reply) and answers as that persona.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "@omega/core";
import { StudioClient, StudioClientError, studioPresetJson, type StudioChatAgentMessage } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const SUPPORT_SOURCE = path.join(FIXTURE, "entries", "support.ts");
const MANIFEST = path.join(FIXTURE, "omega.studio.json");
const ADA = "Persona: Ada. Answer briefly.";
const BO = "Persona: Bo. Answer warmly.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function serve(location?: string): Promise<{ server: StudioServerHandle; api: StudioClient; store: StudioDevStore; location: string }> {
  const dir = location === undefined ? await mkdtemp(path.join(tmpdir(), "studio-presets-")) : path.dirname(location);
  if (location === undefined) cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = location ?? path.join(dir, "studio.sqlite");
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: file });
  const token = "studio_presets_test_token_00000000000000000";
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => store.close(), () => server.close());
  return { server, api: new StudioClient({ baseUrl: server.url, token }), store, location: file };
}

async function say(api: StudioClient, threadId: string, message: string, preset?: { id: string; version?: number } | null): Promise<StudioChatAgentMessage> {
  const run = await api.sendChatMessage(threadId, { message, ...(preset === undefined ? {} : { preset }) });
  const chat = await api.chat(threadId, run.id);
  return chat.transcript.at(-1) as StudioChatAgentMessage;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  const error = await promise.then(() => undefined, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(StudioClientError);
  return error as StudioClientError;
}

// support streams its replies word by word (STREAM_DELAY_MS apart): a test that waits for several replies in turn needs
// more than vitest's 5 s.
describe("Run presets on support (scripted, deterministic function model)", { timeout: 30_000 }, () => {
  it("fake-detector: the scripted model gets each preset's instructions (asserts them, replies differently); the graph stays identical", async () => {
    const sourceBefore = sha(SUPPORT_SOURCE);
    const manifestBefore = sha(MANIFEST);
    const { api, store } = await serve();
    const fingerprint = (await api.entry("support")).fingerprint;
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const b = await api.createPreset("support", { name: "Bo", config: { instructions: BO } });
    const thread = await api.createThread({ entryId: "support" });
    const first = await say(api, thread.id, "hi", { id: a.id });
    expect(first).toMatchObject({ status: "succeeded", text: "Ada: Reply 1 to: hi" });
    // The same thread under preset B: B is given A's turn (state), and says so.
    const second = await say(api, thread.id, "and now?", { id: b.id });
    expect(second).toMatchObject({ status: "succeeded", text: "Bo: Reply 2 to: and now? (after Ada)" });
    const plain = await say(api, thread.id, "plain", null);
    expect(plain).toMatchObject({ status: "succeeded", text: "Reply 3 to: plain" });
    // The model really checks: instructions that are not a persona fail the reply with its assertion.
    const odd = await api.createPreset("support", { name: "Odd", config: { instructions: "Be someone else." } });
    const failed = await say(api, (await api.createThread({ entryId: "support" })).id, "hi", { id: odd.id });
    expect(failed.status).toBe("failed");
    expect(failed.error).toContain("unexpected system prompt");
    // One graph: the entry's fingerprint, each run's drift and the graph each run stored are the same.
    expect((await api.entry("support")).fingerprint).toBe(fingerprint);
    const runIds = [first.runId, second.runId, plain.runId];
    const drifts = await Promise.all(runIds.map((runId) => api.runDrift(runId)));
    expect(new Set(drifts.map((drift) => drift.ranOn)).size).toBe(1);
    for (const drift of drifts) expect(drift).toMatchObject({ graph: "current", ranOn: drifts[0]!.current, changedNodes: [] });
    const graphs = new Set(runIds.map((runId) => canonicalJson(store.index.get(runId)!.workflow)));
    expect(graphs.size).toBe(1);
    // Studio never writes source.
    expect(sha(SUPPORT_SOURCE)).toBe(sourceBefore);
    expect(sha(MANIFEST)).toBe(manifestBefore);
  });

  it("a run record carries the preset id and version; one thread records both presets", async () => {
    const { api, store } = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const b = await api.createPreset("support", { name: "Bo", config: { instructions: BO } });
    const thread = await api.createThread({ entryId: "support" });
    const one = await api.sendChatMessage(thread.id, { message: "hi", preset: { id: a.id } });
    const two = await api.runOnThread(thread.id, { input: "hello", preset: { id: b.id } });
    expect((await api.getRun(one.id)).preset).toEqual({ id: a.id, name: "Ada", version: 1 });
    expect(two.preset).toEqual({ id: b.id, name: "Bo", version: 1 });
    expect(two.output).toBe("Bo: Reply 1 to: hello");
    const record = await store.runs.get(one.id);
    expect(record?.input.metadata?.studioPreset).toEqual({ id: a.id, name: "Ada", version: 1, incarnation: a.incarnation, agents: { support: { instructions: ADA } } });
    const plain = await api.run({ entry: "support", input: "x" });
    expect(plain.preset).toBeUndefined();
    // The run's metadata.studioPreset is the server's alone.
    const reserved = await refusal(api.run({ entry: "support", input: "x", metadata: { studioPreset: { id: a.id, name: "Ada", version: 1 } } }));
    expect([reserved.status, reserved.code]).toEqual([400, "invalid_run"]);
  });

  it("an edit makes v2 with a diff and leaves v1 as it was; activating v1 reproduces v1's reply", async () => {
    const { api } = await serve();
    const a = await api.createPreset("support", { name: "Ada", config: { instructions: ADA, metadata: { team: "care" } } });
    const v1Reply = (await say(api, (await api.createThread({ entryId: "support" })).id, "hello", { id: a.id })).text;
    expect(v1Reply).toBe("Ada: Reply 1 to: hello");
    const edited = await api.createPresetVersion(a.id, { config: { instructions: "Persona: Cy. Answer briefly.", metadata: { team: "care" } }, note: "Cy" });
    expect([edited.activeVersion, edited.latestVersion]).toEqual([2, 2]);
    expect(edited.versions[0]!.config).toEqual({ instructions: ADA, metadata: { team: "care" } });
    expect((await api.presetDiff(a.id, 1, 2)).changes).toEqual([
      { path: "$.instructions", kind: "changed", before: ADA, after: "Persona: Cy. Answer briefly." }
    ]);
    expect((await say(api, (await api.createThread({ entryId: "support" })).id, "hello", { id: a.id })).text).toBe("Cy: Reply 1 to: hello");
    // Nothing changed is not a version.
    const same = await refusal(api.createPresetVersion(a.id, { config: { instructions: "Persona: Cy. Answer briefly.", metadata: { team: "care" } } }));
    expect([same.status, same.code, same.details?.path]).toEqual([422, "invalid_preset", "$.config"]);
    const rolledBack = await api.activatePresetVersion(a.id, 1);
    expect([rolledBack.activeVersion, rolledBack.latestVersion]).toEqual([1, 2]);
    const again = await say(api, (await api.createThread({ entryId: "support" })).id, "hello", { id: a.id });
    expect(again.text).toBe(v1Reply);
    expect((await api.getRun(again.runId)).preset).toEqual({ id: a.id, name: "Ada", version: 1 });
    // A run may pin a version whatever is active.
    expect((await api.run({ entry: "support", input: "hello", preset: { id: a.id, version: 2 } })).output).toBe("Cy: Reply 1 to: hello");
    expect((await refusal(api.activatePresetVersion(a.id, 3))).status).toBe(404);
  });

  it("an invalid context gets 422 with the path; a valid one reaches the agent's tool", async () => {
    const { api } = await serve();
    const bad = await refusal(api.createPreset("support", { name: "Gold", config: { context: { tier: "gold" } } }));
    expect([bad.status, bad.code, bad.details?.path]).toEqual([422, "invalid_context", "$.config.context.tier"]);
    const missing = await refusal(api.createPreset("support", { name: "None", config: { context: { locale: "en" } } }));
    expect([missing.status, missing.code]).toEqual([422, "invalid_context"]);
    expect(String(missing.details?.path)).toMatch(/^\$\.config\.context/);
    const runtime = await refusal(api.run({ entry: "support", input: "x", metadata: { context: { tier: 3 } } }));
    expect([runtime.status, runtime.code, runtime.details?.path]).toEqual([422, "invalid_context", "$.metadata.context.tier"]);
    const pro = await api.createPreset("support", { name: "Pro", config: { context: { tier: "pro" } } });
    const reply = await say(api, (await api.createThread({ entryId: "support" })).id, "where is order 42?", { id: pro.id });
    expect(reply).toMatchObject({ status: "succeeded", text: "Order 42 has shipped (pro)." });
  });

  it("a gear edit changes only the declared field; undeclared fields and nodes are refused with their path", async () => {
    const { api } = await serve();
    const catalog = await api.presets("support");
    expect(catalog.options.nodes).toEqual([{ nodeId: "support", schema: expect.objectContaining({ type: "object" }) }]);
    expect(catalog.options.agents).toEqual([expect.objectContaining({ nodeId: "support", agentId: "support", tools: ["lookup_order"], inline: false })]);
    const tuned = await api.createPreset("support", { name: "Tuned", config: { instructions: ADA, nodes: { support: { temperature: 0.5, signature: "A" } } } });
    const gear = await api.createPresetVersion(tuned.id, {
      config: { instructions: ADA, nodes: { support: { temperature: 0.2, signature: "A" } } }, note: "gear: support"
    });
    expect((await api.presetDiff(tuned.id, 1, 2)).changes).toEqual([{ path: "$.nodes.support.temperature", kind: "changed", before: 0.5, after: 0.2 }]);
    expect(gear.versions[0]!.config.nodes).toEqual({ support: { temperature: 0.5, signature: "A" } });
    const reply = await say(api, (await api.createThread({ entryId: "support" })).id, "hi", { id: tuned.id });
    expect(reply.text).toBe("Ada: Reply 1 to: hi [t=0.2]");
    const run = await api.getRun(reply.runId);
    expect(run.preset).toEqual({ id: tuned.id, name: "Tuned", version: 2 });
    const undeclared = await refusal(api.createPresetVersion(tuned.id, { config: { nodes: { support: { color: "red" } } } }));
    expect([undeclared.status, undeclared.details?.path]).toEqual([422, "$.config.nodes.support.color"]);
    const outOfRange = await refusal(api.createPresetVersion(tuned.id, { config: { nodes: { support: { temperature: 3 } } } }));
    expect([outOfRange.status, outOfRange.details?.path]).toEqual([422, "$.config.nodes.support.temperature"]);
    const node = await refusal(api.createPresetVersion(tuned.id, { config: { nodes: { input: { temperature: 0.1 } } } }));
    expect([node.status, node.details?.path]).toEqual([422, "$.config.nodes.input"]);
  });

  it("a tool subset reaches the model; a tool the agent lacks is refused with its path", async () => {
    const { api } = await serve();
    const none = await api.createPreset("support", { name: "No tools", config: { tools: [] } });
    const reply = await say(api, (await api.createThread({ entryId: "support" })).id, "where is order 42?", { id: none.id });
    expect(reply).toMatchObject({ status: "succeeded", text: "I can't look up orders here.", toolCalls: [] });
    const wrong = await refusal(api.createPreset("support", { name: "Wrong", config: { tools: ["lookup_order", "refund"] } }));
    expect([wrong.status, wrong.code, wrong.details?.path]).toEqual([422, "invalid_preset", "$.config.tools[1]"]);
  });

  it("the entry's default preset runs when a run names none; null runs the agent as written; presets survive a restart", async () => {
    const first = await serve();
    const a = await first.api.createPreset("support", { name: "Ada", config: { instructions: ADA }, default: true });
    expect((await first.api.presets("support")).defaultPresetId).toBe(a.id);
    const thread = await first.api.createThread({ entryId: "support" });
    expect((await say(first.api, thread.id, "hi")).text).toBe("Ada: Reply 1 to: hi");
    expect((await say(first.api, thread.id, "and?", null)).text).toBe("Reply 2 to: and?");
    await first.server.close();
    first.store.close();
    const second = await serve(first.location);
    const after = await second.api.presets("support");
    expect(after.defaultPresetId).toBe(a.id);
    expect(after.presets.map((preset) => [preset.name, preset.activeVersion, preset.default])).toEqual([["Ada", 1, true]]);
    expect((await second.api.run({ entry: "support", input: "again" })).preset).toEqual({ id: a.id, name: "Ada", version: 1 });
    // Copy as JSON: the version as a developer would move it into source; the same version copies the same text.
    const copied = studioPresetJson(after.presets[0]!, after.presets[0]!.versions[0]!);
    expect(JSON.parse(copied)).toEqual({ config: { instructions: ADA }, entry: "support", id: a.id, preset: "Ada", version: 1 });
    expect(studioPresetJson(after.presets[0]!, after.presets[0]!.versions[0]!)).toBe(copied);
    const deleted = await second.api.deletePreset(a.id);
    expect(deleted).toEqual({ presetId: a.id, entryId: "support", deletedVersions: 1, wasDefault: true });
    expect((await second.api.presets("support")).defaultPresetId).toBeNull();
    expect((await second.api.run({ entry: "support", input: "again" })).preset).toBeUndefined();
    expect((await refusal(second.api.run({ entry: "support", input: "x", preset: { id: a.id } }))).code).toBe("preset_not_found");
  });
});
