// W5 acceptance, end to end: the BUILT `omega dev` CLI as real OS processes (restarted, and killed with SIGKILL),
// its real worker and SQLite dev store, on a copy of the Studio fixture project. `router`, `slow-steps` and
// `checkout` use function models or fixture tools (deterministic); `nested` has no model; `leaky`, added to one copy,
// is a function model (deterministic) that echoes its manifest env value split over two pieces, and `cutoff` and
// `withdrawn`, added to another, break partway through theirs (the second on a live modelRouter). Nothing else is faked.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { REDACTED_PLACEHOLDER } from "@omega/core";
import { StudioClientError, type StudioModeFrame, type StudioRunView, type StudioSseFrame, type StudioStreamMode } from "@omega/studio-protocol";
import { ROUTE_PIECES } from "../fixtures/studio-fixture/entries/router.js";
import { fixtureCopy, killDevs, poll, removeTempDirs, startDev, type Dev } from "./dev-cli.js";

const ROUTER_INPUT = { question: "Which lane?" };
const LEAKY_SECRET = "w5-e2e-value-0123456789abcdefSECRET";
const LEAKY_HALVES = [LEAKY_SECRET.slice(0, 14), LEAKY_SECRET.slice(14)];
const LEAKY_ENTRY = `// W5 e2e entry: a function model (deterministic) that echoes its manifest env value split inside it,
// and ends on how the value starts ("w5").
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from "@omega/core";
import type { ModelProvider, ModelStreamEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const value = process.env.LEAKY_SECRET ?? "none";
const pieces = ["key=" + value.slice(0, 14), value.slice(14) + ", ", "thanks, w5"];
const answer = functionModel({ id: "leaky-function-deterministic", respond: async () => pieces.join("") });
const model: ModelProvider = { id: "leaky-function-deterministic", supports: ["text"], generate: (request) => answer.generate(request),
  async *stream(request): AsyncIterable<ModelStreamEvent> {
    const response = await answer.generate(request);
    for (const content of pieces) yield { kind: "model.stream.delta", content };
    yield { kind: "model.stream.completed", response };
  } };
export const workflow = defineWorkflow({ id: "leaky", name: "Leaky", steps: [inputStep("input"),
  agentStep("echo", agent({ id: "leaky-agent", name: "Leaky", model: model.id, instructions: "Echo.", memory: false })), outputStep("final")] });
export const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
`;

// W5 e2e entries cut off partway through their manifest env value (e2e/cutoff-entry.ts, also copied by studio-ui's
// run-protocol e2e): a stream that breaks (`cutoff`, the run fails), and a live-streaming modelRouter whose first
// route breaks the same way and is retracted before the second answers (`withdrawn`, the run succeeds).
const CUTOFF_SECRET = "QF4Y-e2e-cutoff-0123456789";
const WITHDRAWN_SECRET = "QF4Z-e2e-withdrawn-9876543210";

/** A fixture copy with the `cutoff` and `withdrawn` entries, each with its manifest env value. */
async function cutoffProject(name: string): Promise<string> {
  const project = await fixtureCopy(name);
  copyFileSync(fileURLToPath(new URL("./cutoff-entry.ts", import.meta.url)), path.join(project, "entries", "cutoff.ts"));
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push({ id: "cutoff", kind: "workflow", module: "./entries/cutoff.ts", export: "cutoff", env: { CUTOFF_SECRET } },
    { id: "withdrawn", kind: "workflow", module: "./entries/cutoff.ts", export: "withdrawn", env: { WITHDRAWN_SECRET } });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return project;
}

/** A fixture copy with the `leaky` entry, its manifest env holding LEAKY_SECRET. */
async function leakyProject(name: string): Promise<string> {
  const project = await fixtureCopy(name);
  writeFileSync(path.join(project, "entries", "leaky.ts"), LEAKY_ENTRY);
  const manifestPath = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { entries: object[] };
  manifest.entries.push({ id: "leaky", kind: "workflow", module: "./entries/leaky.ts", export: "workflow", env: { LEAKY_SECRET } });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  return project;
}

/** Reads the store file itself (read-only). */
function withStore<T>(dev: Dev, read: (db: any) => T): T {
  const store = dev.stdout().match(/Runs are kept in (.+) \(this machine only\)/)?.[1];
  if (store === undefined) throw new Error("omega dev did not print its store");
  const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (file: string, options: object) => any };
  const db = new DatabaseSync(store, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

/** Rows of a run's stored events that hold a checkpoint (its state), read from the store file itself. */
function storedCheckpointRows(dev: Dev, runId: string): number {
  return withStore(dev, (db) => Number(db.prepare(`SELECT COUNT(*) AS n FROM studio_run_events WHERE run_id = ? AND (event_json LIKE '%"checkpoint":{%' OR
      (kind = 'workflow.checkpointed' AND event_json LIKE '%"state"%'))`).get(runId).n));
}

/** Every stored event row of a run, as the store file holds it (manifest env values are replaced only in what is sent). */
const storedRows = (dev: Dev, runId: string): string[] =>
  withStore(dev, (db) => (db.prepare("SELECT event_json FROM studio_run_events WHERE run_id = ? ORDER BY seq").all(runId) as Array<{ event_json: string }>)
    .map((row) => row.event_json));

afterEach(() => killDevs());
afterAll(async () => { killDevs(); await removeTempDirs(); });

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

async function readModes(
  dev: Dev, runId: string, modes: readonly StudioStreamMode[], subgraphs = true
): Promise<{ frames: StudioSseFrame[]; mode: StudioModeFrame[] }> {
  const frames: StudioSseFrame[] = [];
  await dev.client.streamRunModes(runId, modes, { lastEventId: "0", onFrame: (frame) => frames.push(frame) }, subgraphs).done;
  return { frames, mode: frames.filter((frame) => !frame.event.startsWith("studio.")).map((frame) => JSON.parse(frame.data) as StudioModeFrame) };
}

const getRun = (dev: Dev, runId: string) => dev.client.getRun(runId);
const until = (dev: Dev, runId: string, done: (run: StudioRunView) => boolean, label: string, ms = 30_000) => poll(() => getRun(dev, runId), done, label, ms);
const stepRunning = (dev: Dev, runId: string, nodeId: string) =>
  until(dev, runId, (run) => run.status === "running" && run.steps.some((step) => step.nodeId === "input") && !run.steps.some((step) => step.nodeId === nodeId),
    `${nodeId} running`);

describe("omega dev run protocol (built CLI; function models (deterministic))", () => {
  it("fake-detector: values frames equal the persisted checkpoint states in order, and route's messages join to its stored output byte for byte", async () => {
    const dev = await startDev(await fixtureCopy("w5-frames"));
    const run = await dev.client.run({ entry: "router", input: ROUTER_INPUT });
    expect(run.status).toBe("succeeded");
    // values: one frame per checkpoint the run persisted, in order, each with exactly that checkpoint's state.
    const { mode: values } = await readModes(dev, run.id, ["values"]);
    const persisted = [...(await dev.client.checkpoints(run.id, { limit: 200 })).items].reverse();
    expect(values.map((frame) => frame.data)).toEqual(persisted.map((item) => ({
      checkpointId: item.checkpoint.id, superstep: item.checkpoint.superstep, values: item.checkpoint.state
    })));
    for (const item of persisted) expect((await dev.client.checkpoint(run.id, item.checkpoint.id)).checkpoint.state).toEqual(item.checkpoint.state);
    // messages: the pieces the model streamed, live, joined, are route's stored output.
    const { mode: messages } = await readModes(dev, run.id, ["messages"]);
    const text = messages.filter((frame) => (frame.data as { nodeId: string }).nodeId === "route").map((frame) => (frame.data as { text: string }).text);
    expect(text).toEqual(ROUTE_PIECES);
    const stored = (run.steps.find((step) => step.nodeId === "route")?.output as { content?: unknown } | undefined)?.content;
    expect(Buffer.from(text.join(""))).toEqual(Buffer.from(String(stored)));
    expect(stored).toBe('{"route":"fast"}');
  }, 90_000);

  it("updates frames hold only the node that finished; a two-mode request gets exactly those two modes; nested frames carry their namespace", async () => {
    const dev = await startDev(await fixtureCopy("w5-modes"));
    const run = await dev.client.run({ entry: "router", input: ROUTER_INPUT });
    const { mode: updates } = await readModes(dev, run.id, ["updates"]);
    const finished = run.steps.filter((step) => step.status === "succeeded").map((step) => [step.nodeId]);
    expect(updates.map((frame) => Object.keys(frame.data as object))).toEqual(finished);
    const raw: StudioSseFrame[] = [];
    await dev.client.streamRun(run.id, { lastEventId: "0", onFrame: (frame) => raw.push(frame) }).done;
    for (const frame of updates) {
      const event = JSON.parse(raw.find((item) => item.id === String(frame.seq))!.data) as { kind: string; nodeId: string };
      expect([event.kind, [event.nodeId]]).toEqual(["workflow.step.finished", Object.keys(frame.data as object)]);
    }
    const two = await readModes(dev, run.id, ["messages", "custom"]);
    expect([...new Set(two.mode.map((frame) => frame.mode))].sort()).toEqual(["custom", "messages"]);
    const events = two.frames.filter((frame) => !frame.event.startsWith("studio.")).map((frame) => frame.event);
    expect([...new Set(events)].sort()).toEqual(["custom", "messages"]);
    expect(two.mode.filter((frame) => frame.mode === "custom").map((frame) => frame.data))
      .toEqual([{ name: "route.thinking", data: { lanes: ["fast", "slow"] } }]);
    const nested = await dev.client.run({ entry: "nested", input: "go" });
    const { mode: tasks } = await readModes(dev, nested.id, ["tasks"]);
    const started = tasks.filter((frame) => (frame.data as { phase: string }).phase === "started")
      .map((frame) => [frame.ns, (frame.data as { nodeId: string }).nodeId]);
    expect(started).toEqual([
      [[], "input"], [[], "research"], [["research"], "input"], [["research"], "echo"], [["research"], "deep"],
      [["research", "deep"], "input"], [["research", "deep"], "note"], [["research", "deep"], "done"], [["research"], "done"], [[], "final"]
    ]);
    const { mode: parentOnly } = await readModes(dev, nested.id, ["tasks"], false);
    expect(parentOnly.every((frame) => frame.ns?.length === 0)).toBe(true);
  }, 90_000);

  it("a manifest env value a model streams split over two pieces reaches no client whole or in halves; the pieces join to the run view's output", async () => {
    const dev = await startDev(await leakyProject("w5-leak"));
    const run = await dev.client.run({ entry: "leaky", input: "go" });
    expect(run.status).toBe("succeeded");
    const expected = `key=${REDACTED_PLACEHOLDER}, thanks, w5`;
    expect((run.steps.find((step) => step.nodeId === "echo")?.output as { content?: unknown } | undefined)?.content).toBe(expected);
    const messages = await readModes(dev, run.id, ["messages"]);
    const pieces = messages.mode.map((frame) => (frame.data as { text: string | null }).text);
    expect(pieces).toEqual(["key=", `${REDACTED_PLACEHOLDER}, `, "thanks, ", "w5"]);
    expect(pieces.join("")).toBe(expected);
    const raw: StudioSseFrame[] = [];
    await dev.client.streamRun(run.id, { lastEventId: "0", onFrame: (frame) => raw.push(frame) }).done;
    expect(raw.filter((frame) => frame.event === "workflow.model.stream")
      .map((frame) => (JSON.parse(frame.data) as { modelStream?: { text?: string } }).modelStream?.text ?? "").join("")).toBe(expected);
    const events = await readModes(dev, run.id, ["events", "debug"]);
    for (const frames of [raw, messages.frames, events.frames]) {
      const body = frames.map((frame) => frame.data).join("\n");
      for (const half of LEAKY_HALVES) expect([half, body.includes(half)]).toEqual([half, false]);
    }
  }, 90_000);

  it("an answer cut off partway through its env value (a broken stream; a live router's retracted draft) sends no character of the value", async () => {
    const dev = await startDev(await cutoffProject("w5-cutoff"));
    const longestStart = (body: string, secret: string) => { let k = secret.length; while (k > 0 && !body.includes(secret.slice(0, k))) k -= 1; return k; };
    for (const [entry, secret, status] of [["cutoff", CUTOFF_SECRET, "failed"], ["withdrawn", WITHDRAWN_SECRET, "succeeded"]] as const) {
      const run = await dev.client.run({ entry, input: "go" });
      expect([entry, run.status]).toEqual([entry, status]);
      const raw: StudioSseFrame[] = [];
      await dev.client.streamRun(run.id, { lastEventId: "0", onFrame: (frame) => raw.push(frame) }).done;
      const modes = await readModes(dev, run.id, ["events", "debug", "messages"]);
      const sent = [JSON.stringify(run), ...raw.map((frame) => frame.data), ...modes.frames.map((frame) => frame.data)].join("\n");
      expect([entry, "sent", longestStart(sent, secret)]).toEqual([entry, "sent", 0]);
      // The content lane's stored text too (step outputs and checkpoints keep a whole value as it ran; bodies replace it).
      const laneRows = storedRows(dev, run.id).filter((row) => row.includes('"workflow.model.stream"'));
      expect(laneRows.length).toBeGreaterThan(0);
      expect([entry, "stored", longestStart(laneRows.join("\n"), secret)]).toEqual([entry, "stored", 0]);
      const messages = (await readModes(dev, run.id, ["messages"])).mode.map((frame) => frame.data as { text: string | null; retracted?: true });
      if (entry === "cutoff") {
        expect(messages.map((message) => message.text)).toEqual(["key=", ""]);
        continue;
      }
      const output = (run.steps.find((step) => step.nodeId === "echo")?.output as { content?: unknown } | undefined)?.content;
      expect(output).toBe(`key=${REDACTED_PLACEHOLDER} end`);
      expect(messages.map((message) => message.retracted === true ? "<retracted>" : message.text))
        .toEqual(["key=", "", "<retracted>", "key=", `${REDACTED_PLACEHOLDER} end`]);
      const after = messages.slice(messages.map((message) => message.retracted === true).lastIndexOf(true) + 1);
      expect(Buffer.from(after.map((message) => message.text ?? "").join("")).equals(Buffer.from(String(output)))).toBe(true);
    }
  }, 90_000);

  it("onDisconnect cancel counts the request that started the run and waits for it: a synchronous POST whose client goes away cancels it", async () => {
    const dev = await startDev(await fixtureCopy("w5-sync-disconnect"));
    for (const onDisconnect of ["cancel", "continue"] as const) {
      const before = new Set((await dev.client.listRuns()).runs.map((run) => run.id));
      const controller = new AbortController();
      const request = fetch(`${dev.url}/studio/v1/runs`, {
        method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${dev.token}`, "content-type": "application/json" },
        body: JSON.stringify({ entry: "slow-steps", input: onDisconnect, onDisconnect })
      }).catch(() => undefined);
      const found = await poll(async () => (await dev.client.listRuns()).runs.find((run) => !before.has(run.id)), (run) => run !== undefined, "the run");
      await stepRunning(dev, found!.id, "step1");
      controller.abort();
      await request;
      const ended = await until(dev, found!.id, (view) => view.status !== "running", "the run's end");
      expect([onDisconnect, ended.status]).toEqual([onDisconnect, onDisconnect === "cancel" ? "cancelled" : "succeeded"]);
    }
    // Answering a request whose client left is not an error the server reports.
    expect(dev.stdout()).not.toMatch(/ERR_STREAM_DESTROYED|Unhandled|uncaught/i);
  }, 90_000);

  it("multitask: reject gives 409; enqueue starts after the first ends; interrupt cancels the first; rollback removes it from history", async () => {
    const dev = await startDev(await fixtureCopy("w5-multitask"));
    const thread = await dev.client.createThread({ entryId: "slow-steps" });
    const input = { input: "go" };
    const first = await dev.client.runOnThread(thread.id, input, { background: true });
    await stepRunning(dev, first.id, "step1");
    const rejected = await refusal(dev.client.runOnThread(thread.id, { ...input, multitaskStrategy: "reject" }));
    expect([rejected.status, rejected.code]).toEqual([409, "thread_busy"]);
    const queued = await dev.client.runOnThread(thread.id, { ...input, multitaskStrategy: "enqueue" }, { background: true });
    expect(queued.status).toBe("queued");
    const firstEnd = await dev.client.join(first.id);
    const second = await dev.client.join(queued.id);
    expect([firstEnd.status, second.status]).toEqual(["succeeded", "succeeded"]);
    expect(Date.parse(second.startedAt)).toBeGreaterThan(Date.parse(firstEnd.endedAt!));
    const busy = await dev.client.runOnThread(thread.id, input, { background: true });
    await stepRunning(dev, busy.id, "step1");
    const interrupting = await dev.client.runOnThread(thread.id, { ...input, multitaskStrategy: "interrupt" }, { background: true });
    expect((await getRun(dev, busy.id)).status).toBe("cancelled");
    expect((await dev.client.join(interrupting.id)).status).toBe("succeeded");
    const doomed = await dev.client.runOnThread(thread.id, input, { background: true });
    await stepRunning(dev, doomed.id, "step1");
    const rolling = await dev.client.runOnThread(thread.id, { ...input, multitaskStrategy: "rollback" }, { background: true });
    expect((await dev.client.join(rolling.id)).status).toBe("succeeded");
    const gone = await refusal(getRun(dev, doomed.id));
    expect([gone.status, gone.details?.rolledBack]).toEqual([404, true]);
    expect((await dev.client.threadRuns(thread.id)).runs.map((run) => run.id)).not.toContain(doomed.id);
    expect((await dev.client.threadHistory(thread.id, { limit: 200 })).items.every((item) => item.runId !== doomed.id)).toBe(true);
    expect((await dev.client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([rolling.id, interrupting.id, busy.id, queued.id, first.id]);
  }, 120_000);

  it("afterSeconds: 2 stays queued for at least 2 s; onDisconnect cancel ends a run whose last stream goes away, continue lets it finish", async () => {
    const dev = await startDev(await fixtureCopy("w5-schedule"));
    const asked = Date.now();
    const delayed = await dev.client.run({ entry: "router", input: ROUTER_INPUT, afterSeconds: 2 }, { background: true });
    expect(delayed.status).toBe("queued");
    const seen: string[] = [];
    const started = await poll(async () => { const run = await getRun(dev, delayed.id); seen.push(run.status); return run; },
      (run) => run.status !== "queued", "the delayed start", 30_000);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(2_000);
    expect(Date.parse(started.startedAt) - Date.parse(delayed.createdAt)).toBeGreaterThanOrEqual(2_000);
    expect(seen.filter((status) => status === "queued").length).toBeGreaterThan(1);
    expect((await dev.client.join(delayed.id)).status).toBe("succeeded");
    for (const onDisconnect of ["cancel", "continue"] as const) {
      const run = await dev.client.run({ entry: "slow-steps", input: "go", onDisconnect }, { background: true });
      const controller = new AbortController();
      const stream = dev.client.streamRun(run.id, { signal: controller.signal, onFrame: () => undefined });
      await stepRunning(dev, run.id, "step1");
      controller.abort();
      await stream.done;
      const ended = await until(dev, run.id, (view) => view.status !== "running", "the run's end");
      expect([onDisconnect, ended.status]).toEqual([onDisconnect, onDisconnect === "cancel" ? "cancelled" : "succeeded"]);
    }
  }, 120_000);

  it("durability exit plus kill -9 leaves an honest 'no checkpoints saved'; sync leaves it interrupted with its checkpoints", async () => {
    const project = await fixtureCopy("w5-durability");
    let dev = await startDev(project);
    const cut: Record<string, string> = {};
    for (const durability of ["exit", "sync"] as const) {
      const run = await dev.client.run({ entry: "slow-steps", input: durability, durability }, { background: true });
      cut[durability] = run.id;
      // Kill omega dev itself once step 1 has been checkpointed (step 2 runs), then start it again on the same store.
      const frames: StudioSseFrame[] = [];
      const controller = new AbortController();
      const stream = dev.client.streamRun(run.id, { signal: controller.signal, onFrame: (frame) => frames.push(frame) });
      await poll(() => frames, (list) => list.filter((frame) => frame.event === "workflow.checkpointed").length >= 2, "step 1's checkpoint");
      dev.child.kill("SIGKILL");
      await dev.exited;
      controller.abort();
      await stream.done.catch(() => undefined);
      dev = await startDev(project);
    }
    const exit = await getRun(dev, cut.exit!);
    expect(exit).toMatchObject({ status: "interrupted", checkpoints: [], steps: [], policy: { durability: "exit" } });
    expect(exit.lastCheckpointId).toBeUndefined();
    const refused = await refusal(dev.client.continueRun(exit.id));
    expect([refused.status, refused.details?.checkpointsSaved]).toEqual([409, 0]);
    expect(refused.message).toContain("saved no checkpoints");
    // Nothing else claims one either: GET /checkpoints, the values stream, the raw stream and the store file agree.
    expect((await dev.client.checkpoints(exit.id, { limit: 200 })).items).toEqual([]);
    expect((await readModes(dev, exit.id, ["values"])).mode).toEqual([]);
    const raw: StudioSseFrame[] = [];
    await dev.client.streamRun(exit.id, { lastEventId: "0", onFrame: (frame) => raw.push(frame) }).done;
    const checkpointed = raw.filter((frame) => frame.event === "workflow.checkpointed").map((frame) => JSON.parse(frame.data) as Record<string, unknown>);
    expect(checkpointed.length).toBeGreaterThanOrEqual(2);
    expect(checkpointed.every((event) => event.checkpoint === undefined && event.checkpointSaved === false)).toBe(true);
    expect(storedCheckpointRows(dev, exit.id)).toBe(0);
    const sync = await getRun(dev, cut.sync!);
    expect(sync).toMatchObject({ status: "interrupted", policy: { durability: "sync" } });
    expect(sync.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(sync.lastCheckpointId).toBe(sync.checkpoints.at(-1)!.id);
    expect((await dev.client.continueRun(sync.id)).status).toBe("succeeded");
    // An exit run that stops on its own saves its checkpoints then, and its values frames equal them.
    const whole = await dev.client.run({ entry: "slow-steps", input: "whole", durability: "exit" });
    expect(whole.status).toBe("succeeded");
    const saved = [...(await dev.client.checkpoints(whole.id, { limit: 200 })).items].reverse();
    expect(saved.length).toBeGreaterThan(0);
    expect((await readModes(dev, whole.id, ["values"])).mode.map((frame) => frame.data)).toEqual(saved.map((item) => ({
      checkpointId: item.checkpoint.id, superstep: item.checkpoint.superstep, values: item.checkpoint.state
    })));
    expect(storedCheckpointRows(dev, whole.id)).toBe(saved.length);
  }, 150_000);

  it("Run again on a failed run creates a new run on the same thread; the old one stays inspectable with its retried node's attempts", async () => {
    const dev = await startDev(await fixtureCopy("w5-rerun"));
    const thread = await dev.client.createThread({ entryId: "checkout" });
    const input = { customer: { name: "Ada" }, items: [{ sku: "A-1", qty: 1 }], priority: "normal", declineCard: true };
    const failed = await dev.client.runOnThread(thread.id, { input });
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((step) => step.nodeId === "charge")).toMatchObject({ status: "failed", attempts: 2 });
    const again = await dev.client.rerun(failed.id);
    expect(again).toMatchObject({ threadId: thread.id, entryId: "checkout", status: "failed", policy: { rerunOf: failed.id } });
    expect(again.id).not.toBe(failed.id);
    expect(again.steps.find((step) => step.nodeId === "input")?.input).toEqual(input);
    expect(await getRun(dev, failed.id)).toMatchObject({ id: failed.id, status: "failed", steps: failed.steps });
    expect((await dev.client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([again.id, failed.id]);
  }, 90_000);
});
