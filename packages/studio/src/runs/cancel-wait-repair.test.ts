// Repair of cancel wait=false: a step that stops inside the signal must not turn a successful
// rollback into a 404, and a step that ignores the abort must not hold the cancel for ever.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime, ProviderRegistry, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { cancelStudioRun } from "./cancel.js";

// The race of P2-1 made deterministic: when `rollbackFirst` is set, the route's own post-signal read waits until the
// background rollback has deleted the run (as it can on a fast-stopping step), then reads.
const race = vi.hoisted(() => ({ rollbackFirst: false }));
vi.mock("../threads/run-views.js", async (original) => {
  const actual = await original<typeof import("../threads/run-views.js")>();
  return { ...actual, readRunView: async (state: Parameters<typeof actual.readRunView>[0], runId: string) => {
    if (race.rollbackFirst && /routes[\\/]runs/.test((new Error().stack ?? "").split("\n")[2] ?? "")) {
      for (let i = 0; i < 300 && state.devStore.policies.tombstoneOf(runId) === undefined; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return actual.readRunView(state, runId);
  } };
});

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  race.rollbackFirst = false; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(mode: "fast" | "ignore") {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-cancel-repair-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const inStep = new Promise<void>((resolve) => { entered = resolve; });
  // `fast` stops the moment the abort fires (inside the signal); `ignore` never looks at it.
  const fastModel = functionModel({ id: "repair-fast-function-deterministic", respond: (request) => new Promise<string>((_, reject) => {
    entered();
    request.signal?.addEventListener("abort", () => reject(request.signal?.reason ?? new Error("aborted")), { once: true });
  }) });
  const ignoreModel = functionModel({ id: "repair-ignore-function-deterministic", respond: async () => { entered(); await gate; return "late"; } });
  const model = mode === "fast" ? fastModel : ignoreModel;
  const workflow: AgentWorkflow = {
    id: mode, name: mode, entryNodeIds: ["input"],
    nodes: [{ id: "input", kind: "input" }, { id: "draft", kind: "agent", config: { agentId: "drafter" } }],
    edges: [{ id: "input-draft", source: "input", target: "draft" }]
  };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const fixture = { workflow, runnerOptions: { runtime, agents: [{ id: "drafter", name: "Drafter", model: model.id, instructions: "Draft", tools: [] }] } };
  const server: StudioServerHandle = await startStudioServer({ fixture, devStore });
  cleanups.push(async () => {
    release();
    await server.close(); devStore.close(); await rm(dir, { recursive: true, force: true });
  });
  const post = (id: string, query: string) => fetch(`${server.url}/studio/v1/runs/${id}/cancel${query}`, {
    method: "POST", body: "{}", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" } });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), post, inStep, release, server };
}

describe("cancel wait=false repair", () => {
  it("answers 202 with a view, never 404, for rollback&wait=false when the rollback lands before the route reads the run", async () => {
    const { client, post, inStep } = await start("fast");
    race.rollbackFirst = true;
    const run = await client.run({ input: "go" }, { background: true });
    await inStep;
    const response = await post(run.id, "?wait=false&action=rollback");
    expect(response.status).toBe(202);
    expect(((await response.json()) as { id: string }).id).toBe(run.id);
    await expect.poll(async () => await client.getRun(run.id).then(() => "present", () => "gone"), { timeout: 5000 }).toBe("gone");
  });

  it("bounds a cancel that already answered: an attempt that never finishes ends it with run_failed at the deadline, and a repeated cancel is bounded the same", async () => {
    const listeners: unknown[] = [];
    const registry = { active: new Map([["r1", { listen: (l: unknown) => { listeners.push(l); } }]]), cancel: () => true };
    const ctx = { registry, index: { get: () => undefined }, runs: { get: async () => undefined } } as unknown as Parameters<typeof cancelStudioRun>[0];
    const signalled = vi.fn();
    await expect(cancelStudioRun(ctx, "r1", { timeoutMs: 50, onSignalled: signalled })).rejects.toMatchObject({ code: "run_failed", status: 503 });
    expect(signalled).toHaveBeenCalledTimes(1);
    // A repeated cancel (either wait) signals again and is bounded by its own deadline, with the same answer.
    await expect(cancelStudioRun(ctx, "r1", { timeoutMs: 50 })).rejects.toMatchObject({ code: "run_failed", status: 503 });
    await expect(cancelStudioRun(ctx, "r1", { timeoutMs: 50, onSignalled: signalled })).rejects.toMatchObject({ code: "run_failed", status: 503 });
  });

  it("does not log a background cancel that found its run already rolled back by a concurrent rollback", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { client, post, inStep, release } = await start("ignore");
      const run = await client.run({ input: "go" }, { background: true });
      await inStep;
      expect((await post(run.id, "?wait=false&action=rollback")).status).toBe(202);
      // The second rollback finds the run already rolled back (404, rolledBack): its answer, not a background failure.
      expect((await post(run.id, "?wait=false&action=rollback")).status).toBe(404);
      release();
      await expect.poll(async () => await client.getRun(run.id).then(() => "present", () => "gone"), { timeout: 5000 }).toBe("gone");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(warn.mock.calls.filter((call) => call[0] === "studio_cancel_background_failed")).toEqual([]);
    } finally { warn.mockRestore(); }
  });
});
