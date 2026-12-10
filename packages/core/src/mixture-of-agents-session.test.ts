import { describe, expect, it, vi } from "vitest";
import type { OmegaApp, OmegaAppRunOptions } from "./framework.js";
import { createMixtureOfAgents } from "./mixture-of-agents.js";
import { createSwarmRouter } from "./swarm-router.js";
import type { RunOutput } from "./types.js";

const SESSION_HISTORY_ERROR =
  "Mixture with a sessionId requires explicit history (use [] for no history); implicit threadStore history cannot be safely shared between concurrent proposers.";

function output(content = "answer", extra: Partial<RunOutput> = {}): RunOutput {
  return {
    id: "run-test",
    agentId: "test",
    sessionId: "session",
    traceId: "trace",
    content,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    ...extra
  };
}

function stubApp(respond: (id: string, input: string, options?: OmegaAppRunOptions) => RunOutput | Promise<RunOutput>) {
  return {
    run: vi.fn(async (id: string, input: string, options?: OmegaAppRunOptions) => respond(id, input, options))
  };
}

describe("createMixtureOfAgents session history handling", () => {
  it("rejects sessionId without explicit history before running any proposer", async () => {
    const app = stubApp(() => output());
    const mixture = createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" });
    await expect(mixture.run("task", { sessionId: "session-1" })).rejects.toThrow(TypeError);
    await expect(mixture.run("task", { sessionId: "session-1" })).rejects.toThrow(SESSION_HISTORY_ERROR);
    expect(app.run).not.toHaveBeenCalled();
  });

  it("gives each proposer and the aggregator a distinct copy of history when sessionId is set", async () => {
    const app = stubApp((id) => output(`${id} answer`));
    const history: NonNullable<OmegaAppRunOptions["history"]> = [];
    const result = await createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" })
      .run("task", { sessionId: "session-1", history });

    expect(result.output).toBe("synth answer");
    expect(app.run).toHaveBeenCalledTimes(3);

    const histories = app.run.mock.calls.map(([, , options]) => options?.history);
    expect(histories).toEqual([[], [], []]);
    expect(new Set(histories).size).toBe(3);
    for (const childHistory of histories) {
      expect(childHistory).not.toBe(history);
      expect(childHistory).toEqual(history);
    }
  });

  it("isolates non-empty history messages across proposers and the aggregator", async () => {
    const history: NonNullable<OmegaAppRunOptions["history"]> = [{ role: "user", content: "earlier" }];
    const app = stubApp((id, _input, options) => {
      options?.history?.push({ role: "assistant", content: `from ${id}` });
      return output(`${id} answer`);
    });
    const result = await createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" })
      .run("task", { sessionId: "session-1", history });

    expect(result.output).toBe("synth answer");
    expect(history).toEqual([{ role: "user", content: "earlier" }]);
    const seen = app.run.mock.calls.map(([, , options]) => options?.history);
    expect(new Set(seen).size).toBe(3);
    expect(seen.map((entries) => entries?.length)).toEqual([2, 2, 2]);
  });

  it("rejects sessionId with null history before running any proposer", async () => {
    const app = stubApp(() => output());
    const mixture = createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" });
    const options = { sessionId: "session-1", history: null } as unknown as OmegaAppRunOptions;
    await expect(mixture.run("task", options)).rejects.toThrow(TypeError);
    await expect(mixture.run("task", options)).rejects.toThrow(SESSION_HISTORY_ERROR);
    expect(app.run).not.toHaveBeenCalled();
  });

  it("gives each participant a distinct copy of history when timeoutMs is set", async () => {
    const history: NonNullable<OmegaAppRunOptions["history"]> = [{ role: "user", content: "earlier" }];
    const app = stubApp((id, _input, options) => {
      options?.history?.push({ role: "assistant", content: `from ${id}` });
      return output(`${id} answer`);
    });
    const result = await createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth", timeoutMs: 5_000 })
      .run("task", { sessionId: "session-1", history });

    expect(result.output).toBe("synth answer");
    expect(app.run).toHaveBeenCalledTimes(3);
    expect(history).toEqual([{ role: "user", content: "earlier" }]);
    const seen = app.run.mock.calls.map(([, , options]) => options?.history);
    expect(new Set(seen).size).toBe(3);
    for (const childHistory of seen) expect(childHistory).not.toBe(history);
    expect(seen.map((entries) => entries?.length)).toEqual([2, 2, 2]);
    for (const [, , options] of app.run.mock.calls) expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("gives each participant its own deep copy of history when sessionId is omitted", async () => {
    const history: NonNullable<OmegaAppRunOptions["history"]> = [{ role: "user", content: "earlier" }];
    const app = stubApp((id, _input, options) => {
      options?.history?.push({ role: "assistant", content: `from ${id}` });
      const first = options?.history?.[0];
      if (first !== undefined) (first as { content: string }).content = `edited by ${id}`;
      return output(`${id} answer`);
    });
    const result = await createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" })
      .run("task", { userId: "user-1", history });

    expect(result.output).toBe("synth answer");
    expect(app.run).toHaveBeenCalledTimes(3);
    expect(history).toEqual([{ role: "user", content: "earlier" }]);
    const seen = app.run.mock.calls.map(([, , options]) => options?.history);
    expect(new Set(seen).size).toBe(3);
    expect(new Set(seen.map((entries) => entries?.[0])).size).toBe(3);
    for (const childHistory of seen) expect(childHistory).not.toBe(history);
    expect(seen.map((entries) => entries?.length)).toEqual([2, 2, 2]);
    for (const [, , options] of app.run.mock.calls) expect(options?.sessionId).toBeUndefined();
  });

  it("passes the same controls snapshot across participants when sessionId is omitted", async () => {
    const app = stubApp((id) => output(`${id} answer`));
    const signal = new AbortController().signal;
    const metadata = { topic: "routing" };
    await createMixtureOfAgents({ app, proposers: ["alpha", "beta"], aggregator: "synth" })
      .run("task", { userId: "user-1", signal, metadata });

    expect(app.run).toHaveBeenCalledTimes(3);
    const controls = app.run.mock.calls[0]?.[2];
    expect(controls).toBeDefined();
    expect(controls).toMatchObject({ userId: "user-1", signal, metadata, maxHandoffs: 0 });
    expect(controls?.sessionId).toBeUndefined();
    expect(controls?.history).toBeUndefined();
    expect(app.run.mock.calls[1]?.[2]).toBe(controls);
    expect(Object.getPrototypeOf(app.run.mock.calls[2]?.[2])).toBeNull();
    expect(app.run.mock.calls[2]?.[2]).toMatchObject({ userId: "user-1", signal, maxHandoffs: 0, metadata: { ...metadata, omegaInputContinuation: "orchestration" } });
  });

  it("runs the swarm router mixture strategy with sessionId on an explicit empty history for every participant", async () => {
    const seen: unknown[] = [];
    const app = {
      getAgent: vi.fn((id: string) => ({ id })),
      run: vi.fn(async (_id: string, _input: string, options?: OmegaAppRunOptions) => { seen.push(options?.history); return output(); })
    };
    const router = createSwarmRouter({
      app: app as unknown as OmegaApp,
      type: "mixture",
      agents: ["alpha", "beta"],
      aggregator: "synth"
    });
    const result = await router.run("task", { sessionId: "session-1" });
    expect(result.strategy).toBe("mixture");
    expect(app.run).toHaveBeenCalledTimes(3);
    for (const history of seen) expect(history).toEqual([]);
    expect(new Set(seen).size).toBe(seen.length);
  });
});
