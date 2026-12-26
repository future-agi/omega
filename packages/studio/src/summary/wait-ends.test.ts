// When a wait for a person ended, through the real /studio/v1 routes: at the latest when the run went on. The run's own
// resume call writes its receipt once the run has ended, so the question's row says it was answered then; the work after
// the answer is agent time all the same, in the totals and in the trace tree. Scripted: no model is called.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  tool,
  toolStep,
  waitStep,
  workflowEdge,
} from "@omega/core";
import {
  withStudioToken,
  type StudioRunTotals,
  type StudioRunView,
  type StudioTraceStep,
  type StudioTraceTree,
  type StudioTraceWait,
} from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_wait_ends_0000000000";
const fetch: typeof globalThis.fetch = (input, init) =>
  globalThis.fetch(input, withStudioToken(TOKEN, init));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A Studio whose one entry asks `questions` side by side, then packs; packing ends when the test says so. */
async function desk(questions: readonly string[]) {
  let begun = () => {},
    end = () => {};
  const packing = new Promise<void>((resolve) => {
      begun = resolve;
    }),
    ended = new Promise<void>((resolve) => {
      end = resolve;
    });
  const pack = tool({
    name: "pack_order",
    description: "Pack the order (a fixture).",
    inputSchema: { type: "object", additionalProperties: true },
    execute: async () => {
      begun();
      await ended;
      return { packed: true };
    },
  });
  const definition = defineWorkflow({
    id: "desk",
    name: "Desk",
    steps: [
      inputStep("input"),
      ...questions.map((id) => waitStep(id, { resumeKey: id, reason: `${id}?` })),
      toolStep("pack", pack, { config: { joinInput: "array" } }),
      outputStep("final"),
    ],
    edges: [
      ...questions.flatMap((id) => [workflowEdge("input", id), workflowEdge(id, "pack")]),
      workflowEdge("pack", "final"),
    ],
  });
  const project: StudioProject = {
    name: "wait-ends-unit",
    root: process.cwd(),
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "desk",
        kind: "workflow",
        label: "Desk",
        source: { module: "./entries/desk.ts", export: "workflow" },
        body: {
          workflow: definition.workflow,
          agents: [],
          tools: [],
          fixture: {
            workflow: definition.workflow,
            app: createOmega({ trace: new InMemoryTraceSink() }),
            definition,
          },
        },
      },
    ],
  };
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-wait-ends-"));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ token: TOKEN, project, devStore });
  cleanups.push(async () => {
    end();
    await server.close();
    devStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const response = await fetch(server.url + route, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    expect(response.status, route).toBe(200);
    return (await response.json()) as T;
  };
  const run = await call<StudioRunView>("POST", "/studio/v1/runs", {
    entry: "desk",
    input: "order 7",
  });
  expect(run.status).toBe("waiting");
  const at = `/studio/v1/runs/${encodeURIComponent(run.id)}`;
  return {
    packing,
    end: () => end(),
    /** The run's own resume call: it answers once the run has ended or waits again. */
    answer: async (id: string) => {
      const { checkpoints } = await call<StudioRunView>("GET", at);
      return call<StudioRunView>("POST", `${at}/resume`, {
        checkpointId: checkpoints.at(-1)!.id,
        metadata: { workflowResumes: { [id]: "yes" } },
      });
    },
    read: async () => {
      const totals = await call<StudioRunTotals>("GET", `${at}/totals`),
        tree = await call<StudioTraceTree>("GET", `${at}/trace-tree`);
      expect(tree.agentMs + tree.humanWaitMs + tree.idleMs).toBe(tree.wallMs);
      const waits = tree.nodes.filter((node): node is StudioTraceWait => node.kind === "wait");
      return {
        totals,
        waits: Object.fromEntries(waits.map((wait) => [wait.nodeId, wait])),
        pack: tree.nodes.find(
          (node): node is StudioTraceStep => node.kind === "step" && node.nodeId === "pack",
        ),
      };
    },
  };
}

describe("a wait for a person ends at the latest when the run goes on", () => {
  it("the work after an answer is the agent's, while it goes on and once the run has ended", async () => {
    const { packing, end, answer, read } = await desk(["size"]);
    await pause(150);
    const before = await read();
    expect(before.totals).toMatchObject({ status: "waiting", waits: 1 });
    expect(before.waits.size).toMatchObject({ status: "waiting", endedAt: null });
    const answered = answer("size");
    await packing;
    await pause(150);
    const live = await read();
    expect(live.totals.status).toBe("running");
    expect(live.pack).toMatchObject({ status: "running", humanWaitMs: 0 });
    expect(live.pack!.agentMs).toBeGreaterThanOrEqual(100);
    expect(live.waits.size!.status).toBe("waited");
    end();
    expect((await answered).status).toBe("succeeded");
    const { totals, waits, pack } = await read();
    expect(totals).toMatchObject({ status: "succeeded", waits: 1 });
    expect(totals.humanWaitMs).toBeGreaterThanOrEqual(100);
    expect(pack).toMatchObject({ status: "succeeded", humanWaitMs: 0 });
    expect(waits.size).toMatchObject({
      status: "waited",
      decision: "answer",
      withdrawn: false,
      endedAt: live.waits.size!.endedAt,
    });
    expect(Date.parse(waits.size!.endedAt!)).toBeLessThanOrEqual(Date.parse(pack!.startedAt!));
  });

  it("a question still open stays open when the run waits again, and ends with its own answer", async () => {
    const { end, answer, read } = await desk(["size", "colour"]);
    end();
    await pause(60);
    expect((await answer("size")).status).toBe("waiting");
    const between = await read();
    expect(between.waits.size!.status).toBe("waited");
    expect(between.waits.colour).toMatchObject({ status: "waiting", endedAt: null });
    await pause(60);
    expect((await answer("colour")).status).toBe("succeeded");
    const { waits, pack } = await read();
    expect(waits.size!.endedAt).toBe(between.waits.size!.endedAt);
    expect(
      Date.parse(waits.colour!.endedAt!) - Date.parse(waits.size!.endedAt!),
    ).toBeGreaterThanOrEqual(50);
    expect(pack).toMatchObject({ status: "succeeded", humanWaitMs: 0 });
  });
});
