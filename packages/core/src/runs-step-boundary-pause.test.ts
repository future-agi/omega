import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunController, FileDurableRunStore, InMemoryDurableRunStore, InMemoryOmegaDurableTaskJournalStore, runOmegaDurableTaskEpoch,
  type AgentSpec, type DurableRunStore, type OmegaDurableTaskStepDefinition, type OmegaRuntime, type RunInput, type RunOutput
} from "./index.js";
import { SqliteDurableRunStore } from "./sqlite.js";

const agent: AgentSpec = { id: "ki56", name: "Pause fixture", instructions: "Synthetic work.", model: "synthetic" };
const directories: string[] = [];
const opened = new Set<SqliteDurableRunStore>();
type Backend = "memory" | "file" | "sqlite";
/** How the runtime call treats an error out of the epoch: let it through, wrap it, or swallow it and answer. */
type Handling = "propagate" | "wrap" | "swallow";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const output = (input: RunInput): RunOutput => ({
  id: "synthetic-output", agentId: agent.id, sessionId: input.sessionId ?? "synthetic-session", traceId: "synthetic-trace",
  content: "done", messages: [], toolResults: [], learningItems: [], memoriesWritten: []
});

/** A worker's store and a second view of the same store, as another process (the operator) opens it. */
async function stores(backend: Backend): Promise<{ store: DurableRunStore; peer: DurableRunStore }> {
  if (backend === "memory") {
    const store = new InMemoryDurableRunStore();
    return { store, peer: store };
  }
  const directory = await mkdtemp(join(tmpdir(), "omega-ki56-pause-"));
  directories.push(directory);
  if (backend === "file") {
    const file = join(directory, "runs.json");
    return { store: new FileDurableRunStore(file), peer: new FileDurableRunStore(file) };
  }
  const database = join(directory, "runs.sqlite");
  const store = await SqliteDurableRunStore.open(database);
  const peer = await SqliteDurableRunStore.open(database);
  opened.add(store);
  opened.add(peer);
  return { store, peer };
}

/**
 * A three-step journaled task whose second step blocks until released. The runtime calls
 * `runOmegaDurableTaskEpoch` the way user code does, with no pause option: the controller wires it.
 */
async function fixture(backend: Backend, options: { epoch?: boolean; handling?: Handling } = {}) {
  const { store, peer } = await stores(backend);
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const calls = { one: 0, two: 0, three: 0 };
  const stepTwoStarted = deferred();
  const stepTwoGate = deferred();
  const signals: AbortSignal[] = [];
  const runtime = {
    run: async (_agent: AgentSpec, input: RunInput): Promise<RunOutput> => {
      if (input.signal !== undefined) signals.push(input.signal);
      if (options.epoch === false) {
        stepTwoStarted.resolve();
        await stepTwoGate.promise;
        return output(input);
      }
      const steps: OmegaDurableTaskStepDefinition[] = [
        { stepId: "one", stepKind: "activity", handler: () => { calls.one += 1; return { result: { n: 1 } }; } },
        {
          stepId: "two", stepKind: "activity",
          handler: async () => { calls.two += 1; stepTwoStarted.resolve(); await stepTwoGate.promise; return { result: { n: 2 } }; }
        },
        { stepId: "three", stepKind: "activity", handler: () => { calls.three += 1; return { result: { n: 3 } }; } }
      ];
      try {
        await runOmegaDurableTaskEpoch({ taskId: "task-ki56", epochId: "epoch-1", steps, journal });
      } catch (error) {
        if (options.handling === "wrap") throw new Error("The tool failed.", { cause: error });
        if (options.handling === "swallow") return { ...output(input), content: "cut short" };
        throw error;
      }
      return output(input);
    }
  } as unknown as OmegaRuntime;
  const controller = new DurableRunController({ store, runtime });
  const operator = new DurableRunController({ store: peer, runtime });
  return { store, peer, journal, calls, stepTwoStarted, stepTwoGate, signals, controller, operator };
}

beforeEach(() => {
  // Freeze only supervision heartbeats; store locks and file I/O stay real, and no test sleeps.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const store of opened) store.close();
  opened.clear();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

for (const backend of ["memory", "file", "sqlite"] as const) {
  describe(`KI-56 step-boundary pause of a claimed durable run (${backend} store)`, () => {
    for (const handling of ["propagate", "wrap", "swallow"] as const) {
      it(`pauses at the next step with no caller wiring, never fails the run, and resumes from the journal (${handling})`, async () => {
        const f = await fixture(backend, { handling });
        const run = await f.controller.submit(agent, { input: "go" });
        const dispatching = f.controller.dispatch(run.id);
        await f.stepTwoStarted.promise;

        const requested = await f.operator.pause(run.id, "hold for review", { ticket: "synthetic-review" });
        expect(requested.status).toBe("running");
        expect(requested.metadata).toMatchObject({ pauseRequest: { reason: "hold for review", metadata: { ticket: "synthetic-review" } } });
        expect(f.signals.every((signal) => !signal.aborted)).toBe(true);

        f.stepTwoGate.resolve();
        const parked = await dispatching;
        expect(parked.status).toBe("paused");
        expect(parked.error ?? "").toBe("");
        expect(parked.output).toBeUndefined();
        expect(parked.checkpoints.at(-1)).toMatchObject({ status: "paused", reason: "hold for review", metadata: { ticket: "synthetic-review" } });
        expect(parked.metadata?.["pauseRequest"]).toBeNull();
        expect(f.calls).toEqual({ one: 1, two: 1, three: 0 });
        expect((await f.journal.list()).map((entry) => `${entry.stepId}:${entry.status}`).sort()).toEqual(["one:succeeded", "two:succeeded"]);
        expect(f.signals.every((signal) => !signal.aborted)).toBe(true);
        expect((await f.peer.get(run.id))?.status).toBe("paused");

        const finished = await f.controller.resume(run.id);
        expect(finished.status).toBe("succeeded");
        expect(finished.output?.content).toBe("done");
        expect(f.calls).toEqual({ one: 1, two: 1, three: 1 });
      });
    }

    it("ignores a request made against another claim", async () => {
      const f = await fixture(backend);
      const run = await f.controller.submit(agent, { input: "go" });
      await f.store.update(run.id, {
        metadata: { pauseRequest: { reason: "old claim", requestedAt: "2020-01-01T00:00:00.000Z", runStartedAt: "2020-01-01T00:00:00.000Z" } }
      });
      f.stepTwoGate.resolve();
      const finished = await f.controller.dispatch(run.id);
      expect(finished.status).toBe("succeeded");
      expect(f.calls).toEqual({ one: 1, two: 1, three: 1 });
    });

    it("leaves a run with no epoch step after the request to finish, never failed", async () => {
      const f = await fixture(backend, { epoch: false });
      const run = await f.controller.submit(agent, { input: "go" });
      const dispatching = f.controller.dispatch(run.id);
      await f.stepTwoStarted.promise;
      expect((await f.operator.pause(run.id)).status).toBe("running");
      f.stepTwoGate.resolve();
      expect(await dispatching).toMatchObject({ status: "succeeded", output: { content: "done" } });
    });

    it("still refuses waitForInput on a running run", async () => {
      const f = await fixture(backend);
      const run = await f.controller.submit(agent, { input: "go" });
      const dispatching = f.controller.dispatch(run.id);
      await f.stepTwoStarted.promise;
      await expect(f.operator.waitForInput(run.id)).rejects.toThrow(
        `Durable run ${run.id} is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish.`
      );
      f.stepTwoGate.resolve();
      expect((await dispatching).status).toBe("succeeded");
    });
  });
}

describe("KI-56 epochs outside a claimed run", () => {
  it("run every step: there is no claim to pause", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const receipt = await runOmegaDurableTaskEpoch({
      taskId: "task-ki56-free", epochId: "epoch-1", journal,
      steps: [
        { stepId: "one", stepKind: "activity", handler: () => ({ result: { n: 1 } }) },
        { stepId: "two", stepKind: "activity", handler: () => ({ result: { n: 2 } }) }
      ]
    });
    expect(receipt.steps.map((step) => step.stepId)).toEqual(["one", "two"]);
  });
});
