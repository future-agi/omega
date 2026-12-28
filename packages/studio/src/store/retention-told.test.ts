// The timed clean-up says what it removed, also while the server runs, and removes nothing where it is told to keep everything:
// on the real SQLite store through a started server with a clock that is moved on.
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StartStudioServerOptions } from "../server.js";
import { StudioDevStore } from "./dev-store.js";

const DAY = 24 * 60 * 60 * 1000;
const START = new Date("2026-06-01T12:00:00.000Z").getTime();
const echo: AgentWorkflow = {
  id: "echo",
  name: "Echo",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output" },
  ],
  edges: [{ id: "e", source: "input", target: "final" }],
};

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A store with `count` single runs that ended `days` ago, and the project a server on it shows. */
async function store(count: number, days: number) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-retention-told-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: START };
  const devStore = await StudioDevStore.open({
    location: path.join(dir, "studio.sqlite"),
    clock: () => new Date(clock.now),
  });
  cleanups.push(() => devStore.close());
  const at = new Date(START - days * DAY).toISOString();
  const insert =
    devStore.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at,
    workflow_json, input_json, steps_json, checkpoints_json) VALUES (?, 'echo', 'succeeded', 1, 't', ?, ?, ?, ?, '{"input":"x"}', '[]', '[]')`);
  devStore.sqlite.exec("BEGIN");
  for (let index = 0; index < count; index++)
    insert.run(`run_${index}`, at, at, at, JSON.stringify(echo));
  devStore.sqlite.exec("COMMIT");
  const project: StudioProject = {
    name: "retention",
    root: dir,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "echo",
        kind: "workflow",
        label: "echo",
        source: { module: "./echo.ts", export: "workflow" },
        body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } },
      },
    ],
  };
  const left = () =>
    Number(devStore.sqlite.prepare("SELECT COUNT(*) AS count FROM studio_runs").get()?.count);
  return { clock, devStore, project, left };
}

/** A server on such a store. */
async function start(count: number, days: number, options: Partial<StartStudioServerOptions> = {}) {
  const { clock, devStore, project, left } = await store(count, days);
  const told = vi.fn();
  const server = await startStudioServer({
    project,
    devStore,
    onRetentionRemoved: told,
    ...options,
  });
  cleanups.push(() => server.close());
  return { clock, server, told, left, rule: () => ruleOf(server) };
}

async function ruleOf(server: { readonly url: string; readonly token: string }): Promise<unknown> {
  const answer = await fetch(`${server.url}/studio/v1/info`, {
    headers: { authorization: `Bearer ${server.token}` },
  });
  return ((await answer.json()) as { store: { retention?: unknown } }).store.retention;
}

const RULE = { maxAgeDays: 30, maxBytes: 2 * 1024 ** 3 };

describe("what the clean-up says", () => {
  it("names the runs of all its passes at the start, not only those of the first", async () => {
    const { server, told, left, rule } = await start(880, 40);
    expect(server.retention.deletedRunIds).toHaveLength(500);
    await vi.waitFor(() => expect(told).toHaveBeenCalled());
    expect(told.mock.calls).toEqual([
      [{ at: new Date(START).toISOString(), runs: 880, atStart: true }],
    ]);
    expect(left()).toBe(0);
    expect(await rule()).toEqual({
      ...RULE,
      removed: { at: new Date(START).toISOString(), runs: 880 },
    });
  });

  it("speaks up while the server runs, once for each clean-up that removed something", async () => {
    const { clock, told, left, rule } = await start(620, 10, { retentionIntervalMs: 20 });
    expect(await rule()).toEqual(RULE);
    expect(told).not.toHaveBeenCalled();
    clock.now = START + 25 * DAY;
    await vi.waitFor(() => expect(told).toHaveBeenCalled(), { timeout: 10_000 });
    expect(left()).toBe(0);
    const at = new Date(clock.now).toISOString();
    expect(await rule()).toEqual({ ...RULE, removed: { at, runs: 620 } });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(told.mock.calls).toEqual([[{ at, runs: 620, atStart: false }]]);
  });

  it.each([
    [3, 3],
    [880, 500],
  ])(
    "removes nothing for a start that finds its port taken; the next start says all %i",
    async (count, firstPass) => {
      const { devStore, project, left } = await store(count, 40);
      const other = createServer();
      await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
      const told = vi.fn();
      const options = { project, devStore, onRetentionRemoved: told };
      await expect(
        startStudioServer({ ...options, port: (other.address() as AddressInfo).port }),
      ).rejects.toMatchObject({ code: "EADDRINUSE" });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([left(), told.mock.calls]).toEqual([count, []]);
      const server = await startStudioServer(options);
      cleanups.push(() => server.close());
      await vi.waitFor(() => expect(told).toHaveBeenCalled());
      const at = new Date(START).toISOString();
      expect(told.mock.calls).toEqual([[{ at, runs: count, atStart: true }]]);
      expect(server.retention.deletedRunIds).toHaveLength(firstPass);
      expect(left()).toBe(0);
      expect(await ruleOf(server)).toEqual({ ...RULE, removed: { at, runs: count } });
    },
  );

  it("goes on when the listener fails", async () => {
    const { left, rule } = await start(2, 40, {
      onRetentionRemoved: () => {
        throw new Error("no terminal");
      },
    });
    expect(left()).toBe(0);
    expect(await rule()).toMatchObject({ removed: { runs: 2 } });
  });
});

describe("a server that is told to keep everything", () => {
  it.each([
    ["by its start option", { keepAllRuns: true }, undefined],
    ["by the environment", {}, "off"],
    ["by the environment in capitals", {}, " OFF "],
  ])("removes nothing, %s", async (_how, options, env) => {
    vi.stubEnv("OMEGA_STUDIO_RETENTION", env);
    const { clock, server, told, left, rule } = await start(3, 400, {
      ...options,
      retentionIntervalMs: 20,
    });
    expect(server.retention).toMatchObject({ applied: true, deletedRunIds: [], overBudget: false });
    clock.now = START + 400 * DAY;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(left()).toBe(3);
    expect(told).not.toHaveBeenCalled();
    expect(await rule()).toBeNull();
  });

  it("follows its start option before the environment", async () => {
    vi.stubEnv("OMEGA_STUDIO_RETENTION", "off");
    expect((await start(3, 40, { keepAllRuns: false })).left()).toBe(0);
  });

  it("applies the rule where the environment has the name without a value", async () => {
    vi.stubEnv("OMEGA_STUDIO_RETENTION", "");
    expect((await start(3, 40)).left()).toBe(0);
  });

  it("does not start on a value it does not know, and removes nothing then", async () => {
    vi.stubEnv("OMEGA_STUDIO_RETENTION", "of");
    await expect(start(3, 40)).rejects.toThrow("OMEGA_STUDIO_RETENTION must be on or off.");
  });
});
