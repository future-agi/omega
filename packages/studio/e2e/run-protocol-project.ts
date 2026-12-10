// In-process fixtures for the stream-mode and run-policy tests in src (no CLI): real apps (createOmega), the real runner and the
// SQLite dev store, served by the real HTTP routes. The only fake is the model: function models (deterministic).
//   talk:   input -> route (agent; streams TALK_PIECES after a short wait, sends one custom frame) -> final
//   nested: input -> outer (workflow: input -> inner (workflow: input -> note (tool) -> done) -> done) -> final
//   slow:   input -> work (agent; answers after the gate opens or SLOW_MS passes) -> final
//   flaky:  input -> charge (tool; fails on every attempt when asked to, retried once) -> final
//   leaky:  input -> echo (agent; streams LEAKY_PIECES, which split the project's env value LEAKY_SECRET) -> final
//   leaky-nested: input -> inner (workflow: input -> echo (the same agent) -> done) -> final
//   cutoff: input -> echo (agent; its stream breaks partway through CUTOFF_SECRET) -> final (the run fails)
//   withdrawn: input -> echo (agent on a live-streaming modelRouter: the first route breaks partway through
//              WITHDRAWN_SECRET and its draft is retracted, the second streams WITHDRAWN_PIECES) -> final
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, modelRouter, outputStep, subworkflowStep, tool, toolStep,
  type ModelProvider, type ModelStreamEvent, type OmegaWorkflow
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { emitStudioCustom, StudioClient } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../src/project/types.js";
import { startStudioServer, type StudioServerHandle, type StudioServerOptions } from "../src/server.js";
import { StudioDevStore } from "../src/store/dev-store.js";

export const TALK_PIECES = ["The fast ", "lane, ", "{\"route\":\"fast\"}"];
export const TALK_ANSWER = TALK_PIECES.join("");
export const SLOW_MS = 5_000;
export const DECLINED = "declined by the fixture (deterministic)";
/** A manifest env value of the project (redacted in every body the server sends), and the pieces a model echoes it in. */
export const LEAKY_SECRET = "w5-leaky-value-0123456789abcdefSECRET";
export const LEAKY_PIECES = [`key=${LEAKY_SECRET.slice(0, 14)}`, `${LEAKY_SECRET.slice(14)}, `, "thanks, w5"];
/** Env values a model is cut off in the middle of (no other text holds their first four characters). */
export const CUTOFF_SECRET = "QF4Y-cutoff-value-0123456789";
export const WITHDRAWN_SECRET = "QF4Z-withdrawn-value-9876543210";
/** The pieces a stream sends before it breaks partway through a value: `key=` and most of the value. */
export const cutPieces = (secret: string): string[] => [`key=${secret.slice(0, 12)}`, secret.slice(12, -3)];
/** The second route's answer after the first one's draft was retracted. */
export const WITHDRAWN_PIECES = [`key=${WITHDRAWN_SECRET.slice(0, 12)}`, `${WITHDRAWN_SECRET.slice(12)} end`];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function streamed(id: string, pieces: readonly string[], before: () => Promise<void>, breaks = false): ModelProvider {
  const answer = functionModel({
    id, respond: async () => { emitStudioCustom("talk.thinking", { pieces: pieces.length }); await before(); return pieces.join(""); }
  });
  return {
    id, supports: ["text"], generate: (request) => answer.generate(request),
    async *stream(request): AsyncIterable<ModelStreamEvent> {
      const response = await answer.generate(request);
      for (const piece of pieces) { yield { kind: "model.stream.delta", content: piece }; await sleep(5); }
      // A deterministic break partway through the answer, as a dropped connection would end it.
      if (breaks) throw new Error("stream broke (fixture, deterministic)");
      yield { kind: "model.stream.completed", response };
    }
  };
}

function entry(id: string, definition: OmegaWorkflow, app: ReturnType<typeof createOmega>): StudioProjectEntry {
  return {
    id, kind: "workflow", label: id, source: { module: `./${id}.ts`, export: "workflow" },
    body: { workflow: definition.workflow, agents: [], tools: [], fixture: { workflow: definition.workflow, app, definition } }
  };
}

/** A gate the `slow` entry's model waits on (or SLOW_MS, whichever comes first). */
export interface SlowGate { open(): void }

export function w5Project(dir: string): { readonly project: StudioProject; readonly gate: SlowGate } {
  const talkModel = streamed("w5-talk-function-deterministic", TALK_PIECES, () => sleep(50));
  const talk = defineWorkflow({
    id: "talk", name: "Talk",
    steps: [inputStep("input"), agentStep("route", agent({ id: "talker", name: "Talker", model: talkModel.id, instructions: "Talk.", memory: false })),
      outputStep("final")]
  });
  const note = tool({ name: "note", description: "Note one thing.", inputSchema: { type: "object", additionalProperties: true },
    execute: async () => ({ noted: true }) });
  const inner = defineWorkflow({ id: "inner", name: "Inner", steps: [inputStep("input"), toolStep("note", note, { arguments: {} }), outputStep("done")] });
  const outer = defineWorkflow({ id: "outer", name: "Outer", steps: [inputStep("input"), subworkflowStep("inner", inner), outputStep("done")] });
  const nested = defineWorkflow({ id: "nested", name: "Nested", steps: [inputStep("input"), subworkflowStep("outer", outer), outputStep("final")] });
  let release: () => void = () => undefined;
  let opened = new Promise<void>((resolve) => { release = resolve; });
  const slowModel = functionModel({ id: "w5-slow-function-deterministic", respond: async () => {
    await Promise.race([opened, sleep(SLOW_MS)]);
    return "slow done";
  } });
  const slow = defineWorkflow({
    id: "slow", name: "Slow",
    steps: [inputStep("input"), agentStep("work", agent({ id: "worker", name: "Worker", model: slowModel.id, instructions: "Work.", memory: false })),
      outputStep("final")]
  });
  const charge = tool({ name: "charge", description: "Charge (a fixture).", inputSchema: { type: "object", additionalProperties: true },
    execute: async (args: { decline?: boolean }) => { if (args.decline === true) throw new Error(DECLINED); return { charged: true }; } });
  const flaky = defineWorkflow({
    id: "flaky", name: "Flaky", steps: [inputStep("input"), toolStep("charge", charge, { retry: { maxAttempts: 2 } }), outputStep("final")]
  });
  const leakyModel = streamed("w5-leaky-function-deterministic", LEAKY_PIECES, () => sleep(5));
  const echo = () => agentStep("echo", agent({ id: "echoer", name: "Echoer", model: leakyModel.id, instructions: "Echo.", memory: false }));
  const leaky = defineWorkflow({ id: "leaky", name: "Leaky", steps: [inputStep("input"), echo(), outputStep("final")] });
  const leakyInner = defineWorkflow({ id: "leaky-inner", name: "Leaky inner", steps: [inputStep("input"), echo(), outputStep("done")] });
  const leakyNested = defineWorkflow({
    id: "leaky-nested", name: "Leaky nested", steps: [inputStep("input"), subworkflowStep("inner", leakyInner), outputStep("final")]
  });
  const cutModel = streamed("w5-cutoff-function-deterministic", cutPieces(CUTOFF_SECRET), () => sleep(5), true);
  const withdrawnModel = modelRouter({ id: "w5-withdrawn-router-deterministic", streamLive: true, providers: [
    streamed("w5-withdrawn-route-1-deterministic", cutPieces(WITHDRAWN_SECRET), () => sleep(5), true),
    streamed("w5-withdrawn-route-2-deterministic", WITHDRAWN_PIECES, () => sleep(5))
  ] });
  const cutAgent = (id: string, model: string) => agentStep("echo", agent({ id, name: id, model, instructions: "Echo.", memory: false }));
  const cutoff = defineWorkflow({ id: "cutoff", name: "Cut off", steps: [inputStep("input"), cutAgent("cutter", cutModel.id), outputStep("final")] });
  const withdrawn = defineWorkflow({
    id: "withdrawn", name: "Withdrawn", steps: [inputStep("input"), cutAgent("withdrawer", withdrawnModel.id), outputStep("final")]
  });
  const app = createOmega({ providers: [talkModel, slowModel, leakyModel, cutModel, withdrawnModel], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "w5-test", root: dir, source: "manifest", secretValues: [LEAKY_SECRET, CUTOFF_SECRET, WITHDRAWN_SECRET],
    entries: [entry("talk", talk, app), entry("nested", nested, app), entry("slow", slow, app), entry("flaky", flaky, app),
      entry("leaky", leaky, app), entry("leaky-nested", leakyNested, app), entry("cutoff", cutoff, app), entry("withdrawn", withdrawn, app)]
  };
  return { project, gate: { open: () => { release(); opened = new Promise<void>((resolve) => { release = resolve; }); } } };
}

export interface W5Server {
  readonly server: StudioServerHandle;
  readonly client: StudioClient;
  readonly devStore: StudioDevStore;
  readonly gate: SlowGate;
  close(): Promise<void>;
}

export async function startW5(options: Partial<StudioServerOptions> = {}): Promise<W5Server> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w5-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore, ...options });
  return {
    server, devStore, gate, client: new StudioClient({ baseUrl: server.url, token: server.token }),
    close: async () => { gate.open(); await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true }); }
  };
}

/** Reads a run stream (raw or in modes) to its end: every frame. */
export async function readFrames(open: (onFrame: (frame: { id: string | undefined; event: string; data: string }) => void) => { done: Promise<void> }) {
  const frames: Array<{ id: string | undefined; event: string; data: string }> = [];
  await open((frame) => frames.push(frame)).done;
  return frames;
}
