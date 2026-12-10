// Run presets and experiments (W12, W16) meet run policies (W5), over the real HTTP routes in one process: the
// real runner, Studio's SQLite dev store and the client. "Run again" repeats a run under the preset version it
// ran with (or as written, when it ran as written), and an experiment's row run as a run of its own; a run
// request whose preset is refused changes nothing on its thread (its multitask strategy is not applied). The
// models are function models (scripted, deterministic): `support` ASSERTS the system prompt it is sent (the
// source instructions or a preset's `Persona: <Name>. …`) and answers as that persona.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, studioExperimentTagOf, studioPresetRunOf, type StudioExperiment, type StudioRunView } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const TOKEN = "studio_presets_policies_test_token_00000000";
const ADA = "Persona: Ada. Answer briefly.";
const CY = "Persona: Cy. Answer briefly.";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function serve(): Promise<{ api: StudioClient; store: StudioDevStore }> {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-rerun-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore: store, token: TOKEN });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: TOKEN }), store };
}

/** What the agent replied in a run of `support` (its output, as text). */
const said = (run: StudioRunView) => JSON.stringify(run.output);

describe("Run presets and experiments with run policies (scripted, deterministic function models)", () => {
  it("fake-detector: a run under a preset repeats under that version, not the active one; the model asserts its persona", async () => {
    const { api, store } = await serve();
    const ada = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    const thread = await api.createThread({ entryId: "support" });
    const first = await api.sendChatMessage(thread.id, { message: "hi", preset: { id: ada.id } });
    expect(first.preset).toEqual({ id: ada.id, name: "Ada", version: 1 });
    expect(said(first)).toContain("Ada: Reply 1 to: hi");
    // Version 2 (another persona) is active now; the repeat still runs version 1.
    expect((await api.createPresetVersion(ada.id, { config: { instructions: CY } })).activeVersion).toBe(2);
    const again = await api.rerun(first.id);
    expect(again).toMatchObject({ status: "succeeded", threadId: thread.id, entryId: "support", policy: { rerunOf: first.id } });
    expect(again.preset).toEqual({ id: ada.id, name: "Ada", version: 1 });
    expect(said(again)).toContain("Ada: Reply 1 to: hi");
    expect(said(again)).not.toContain("Cy:");
    // The server wrote the preset into the new run's metadata itself (the request carried no server-written key).
    expect(studioPresetRunOf((await store.runs.get(again.id))!.input.metadata)).toMatchObject({ id: ada.id, version: 1 });
    // In chat the repeat is another reply to the same message (as a retry is): the thread's latest view ends at it,
    // and the first reply stays one choice away, unchanged.
    const chat = await api.chat(thread.id);
    expect([chat.leaf, chat.transcript.map((message) => message.text)]).toEqual([again.id, ["hi", "Ada: Reply 1 to: hi"]]);
    expect(chat.navigation[1]!.choices.map((choice) => choice.id)).toEqual([first.id, again.id]);
    expect((await api.chat(thread.id, first.id)).transcript.at(-1)).toMatchObject({ runId: first.id, text: "Ada: Reply 1 to: hi" });
    // A run of the active version says Cy: the version pin above is what kept Ada.
    const now = await api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi", preset: { id: ada.id } });
    expect(said(now)).toContain("Cy: Reply 1 to: hi");
  }, 60_000);

  it("a run under a preset that sets a node field (configurable) repeats with it: the model is given the same temperature", async () => {
    const { api, store } = await serve();
    const tuned = await api.createPreset("support", { name: "Tuned", config: { instructions: ADA, nodes: { support: { temperature: 0.5 } } } });
    const first = await api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi", preset: { id: tuned.id } });
    expect(said(first)).toContain("Ada: Reply 1 to: hi [t=0.5]");
    expect((await store.runs.get(first.id))!.input.metadata?.configurable).toEqual({ support: { temperature: 0.5 } });
    const again = await api.rerun(first.id);
    expect(again).toMatchObject({ status: "succeeded", preset: { id: tuned.id, name: "Tuned", version: 1 }, policy: { rerunOf: first.id } });
    expect(said(again)).toContain("Ada: Reply 1 to: hi [t=0.5]");
    expect((await store.runs.get(again.id))!.input.metadata?.configurable).toEqual({ support: { temperature: 0.5 } });
  }, 60_000);

  it("a run under the entry's default preset repeats under it after the default is cleared; a run as written repeats as written", async () => {
    const { api } = await serve();
    const ada = await api.createPreset("support", { name: "Ada", config: { instructions: ADA } });
    await api.setDefaultPreset("support", ada.id);
    const underDefault = await api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "hi" });
    expect(underDefault.preset).toEqual({ id: ada.id, name: "Ada", version: 1 });
    const asWritten = await api.sendChatMessage((await api.createThread({ entryId: "support" })).id, { message: "plain", preset: null });
    expect(asWritten.preset).toBeUndefined();
    expect(said(asWritten)).toContain("Reply 1 to: plain");
    await api.setDefaultPreset("support", null);
    const againDefault = await api.rerun(underDefault.id);
    expect(againDefault).toMatchObject({ status: "succeeded", preset: { id: ada.id, name: "Ada", version: 1 }, policy: { rerunOf: underDefault.id } });
    expect(said(againDefault)).toContain("Ada: Reply 1 to: hi");
    await api.setDefaultPreset("support", ada.id);
    const againPlain = await api.rerun(asWritten.id);
    expect(againPlain).toMatchObject({ status: "succeeded", policy: { rerunOf: asWritten.id } });
    expect(againPlain.preset).toBeUndefined();
    expect(said(againPlain)).toContain("Reply 1 to: plain");
    expect(said(againPlain)).not.toContain("Ada:");
  }, 60_000);

  it("an experiment's row run repeats as a run of its own: same preset version, no experiment tag, the experiment unchanged", async () => {
    const { api, store } = await serve();
    await api.addDatasetRow("again", { input: { question: "Which lane?" } });
    const preset = await api.createPreset("router", { name: "A", config: { instructions: "Route: always pick a lane." } });
    const started = await api.startExperiment({
      dataset: "again", entry: "router", preset: { id: preset.id },
      evaluators: [{ kind: "workflow.node.completed", params: { ids: ["route", "fast", "final"] } }]
    });
    let experiment: StudioExperiment = started;
    for (const deadline = Date.now() + 30_000; experiment.status === "running" && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      experiment = await api.experiment(started.id);
    }
    expect(experiment).toMatchObject({ status: "completed", total: 1, done: 1, scored: 1 });
    const rowRun = experiment.results[0]!.runId!;
    const again = await api.rerun(rowRun);
    expect(again).toMatchObject({ status: "succeeded", entryId: "router", threadId: null, preset: { id: preset.id, version: 1 } });
    const record = (await store.runs.get(again.id))!;
    expect(studioExperimentTagOf(record.input.metadata)).toBeUndefined();
    expect(record.input.input).toEqual({ question: "Which lane?" });
    expect((await api.experiment(started.id)).results.map((result) => result.runId)).toEqual([rowRun]);
  }, 60_000);

  it("a run request whose preset is refused leaves the thread's running run alone: interrupt is not applied", async () => {
    const { api } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    // The reply streams word by word (STREAM_DELAY_MS, 250 ms apart), so this turn is still running when the next request comes.
    const busy = await api.sendChatMessage(thread.id, { message: "hi there, how are you on this fine day, friend?" }, { background: true });
    const refused = await api.runOnThread(thread.id, { input: "next", multitaskStrategy: "interrupt", preset: { id: "no-such-preset" } })
      .then(() => undefined, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioClientError);
    expect([(refused as StudioClientError).status, (refused as StudioClientError).code]).toEqual([404, "preset_not_found"]);
    expect((await api.getRun(busy.id)).status).toBe("running");
    expect(await api.join(busy.id)).toMatchObject({ status: "succeeded" });
    expect((await api.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([busy.id]);
  }, 60_000);
});
