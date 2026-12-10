// The `tree` entry kind in one process: the fixture's `tree` entry (scripted solver and certifier, deterministic)
// through the real entry kind, runner, dev store and routes. The tree events reach the run's `custom` stream,
// fold to exactly the tree step's output (TreeResult.nodes), and replay the same from the store after a restart.
import { mkdtemp, rm } from "node:fs/promises";
import type { VerifiedTaskTreeOptions } from "@omega/core";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  foldStudioTree, StudioClient, studioTreeEventOfFrame,
  type StudioModeFrame, type StudioTreeEvent, type StudioTreeResult, type StudioTreeEntryDefinition
} from "@omega/studio-protocol";
import { FIRST_DRAFT_EVIDENCE, GOALS, ROOT_MS, tree } from "../../fixtures/studio-fixture/entries/tree.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_TREE_STEP, treeEntryKind } from "./kind.js";
import { StudioTreeWatch } from "./watch.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The comparison the wave names: ids, parents, statuses and verdicts. */
const shape = (nodes: ReadonlyArray<{ id: string; parentId: string | null; status: string; verdict: string | null }>) =>
  nodes.map(({ id, parentId, status, verdict }) => ({ id, parentId, status, verdict }));

/** An independent fold, written here: each task as the last event that names it (as itself or a change) left it. */
function foldHere(events: readonly StudioTreeEvent[]) {
  const nodes = new Map<string, { id: string; parentId: string | null; status: string; verdict: string | null }>();
  for (const event of events) {
    for (const seen of [...event.changes, ...(event.node === null ? [] : [event.node])]) {
      const verdict = nodes.get(seen.id)?.verdict ?? null;
      nodes.set(seen.id, { id: seen.id, parentId: seen.parentId, status: seen.status, verdict });
    }
    if (event.node !== null && event.verdict !== null) nodes.get(event.node.id)!.verdict = event.verdict;
  }
  return [...nodes.values()];
}

function project(dir: string): StudioProject {
  const body = treeEntryKind.load(tree, { module: { tree }, where: "./entries/tree.ts#tree" });
  return {
    name: "w13-test", root: dir, source: "manifest", secretValues: [],
    entries: [{ id: "tree", kind: "tree", label: "Release check", source: { module: "./entries/tree.ts", export: "tree" }, body }]
  };
}

async function serve(dir: string): Promise<{ server: StudioServerHandle; client: StudioClient; close(): Promise<void> }> {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project: project(dir), devStore });
  let closed = false;
  const close = async () => { if (closed) return; closed = true; await server.close(); devStore.close(); };
  cleanups.push(close);
  return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }), close };
}

async function treeEvents(client: StudioClient, runId: string): Promise<StudioTreeEvent[]> {
  const events: StudioTreeEvent[] = [];
  await client.streamRunModes(runId, ["custom"], {
    lastEventId: "0",
    onFrame: (frame) => {
      if (frame.event !== "custom") return;
      const event = studioTreeEventOfFrame(JSON.parse(frame.data) as StudioModeFrame);
      if (event !== undefined) events.push(event);
    }
  }).done;
  return events;
}

describe("tree entries (scripted solver and certifier, deterministic)", () => {
  it("the watch sends every change as it happens: the fold before `end` already equals TreeResult.nodes", async () => {
    const events: StudioTreeEvent[] = [];
    const watch = new StudioTreeWatch({ prefix: "unit", emit: (event) => events.push(event) });
    const context = { runTree: (goal: string, options: VerifiedTaskTreeOptions) => watch.run(goal, options), signal: undefined };
    const result = await (tree as StudioTreeEntryDefinition).run({ version: "2.4.0" }, context);
    expect(result.verified).toBe(true);
    const end = events.at(-1)!;
    expect(end).toMatchObject({ kind: "end", node: null, verified: true, changes: [] });
    const lastVerdict = new Map(events.filter((event) => event.verdict !== null).map((event) => [event.node!.id, event.verdict]));
    const fromResult = result.nodes.map((node) => ({
      id: node.id, parentId: node.parentId ?? null, status: node.status, verdict: lastVerdict.get(node.id) ?? null
    }));
    expect(shape(foldStudioTree(events.slice(0, -1)).nodes)).toEqual(fromResult);
    expect(foldHere(events)).toEqual(fromResult);
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    const fold = foldStudioTree(events);
    const byGoal = (goal: string) => fold.nodes.find((node) => node.goal === goal || node.firstGoal === goal)!;
    expect(byGoal(GOALS.changelog).certificates.map((item) => [item.attempt, item.verdict, item.evidence])).toEqual([
      [1, "fail", FIRST_DRAFT_EVIDENCE], [2, "pass", "Every merged change is listed, the breaking one first."]
    ]);
    expect(byGoal(GOALS.email)).toMatchObject({ status: "pruned", verdict: null, revised: false });
    expect(byGoal(GOALS.tag)).toMatchObject({ goal: GOALS.signedTag, revised: true, status: "verified", verdict: "pass" });
    expect(byGoal(GOALS.tests).certificates.map((item) => [item.verdict, item.composed])).toEqual([["insufficient", false], ["pass", true]]);
    // The tree grows during the run: tasks appear at several events, not all at once.
    const counts = events.map((_, index) => foldStudioTree(events.slice(0, index + 1)).nodes.length);
    expect(new Set(counts).size).toBeGreaterThanOrEqual(3);
  });

  it("fake-detector: the run's custom frames fold to the tree step's output, and replay the same after a restart", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w13-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const first = await serve(dir);
    const run = await first.client.run({ entry: "tree", input: { version: "2.4.0" } });
    expect(run.status).toBe("succeeded");
    const output = (run.steps.find((step) => step.nodeId === STUDIO_TREE_STEP)?.output as unknown as { content: StudioTreeResult }).content;
    expect(output.verified).toBe(true);
    expect(output.nodes).toHaveLength(7);
    const live = await treeEvents(first.client, run.id);
    expect(live.length).toBeGreaterThan(20);
    expect(new Set(live.map((event) => event.tree))).toEqual(new Set([output.tree]));
    expect(shape(foldStudioTree(live).nodes)).toEqual(shape(output.nodes));
    expect(foldHere(live)).toEqual(shape(output.nodes));
    await first.close();
    const second = await serve(dir);
    const replayed = await treeEvents(second.client, run.id);
    expect(replayed).toEqual(live);
    expect(shape(foldStudioTree(replayed).nodes)).toEqual(shape(output.nodes));
  });

  it("a cancelled signal stops the tree at its next port call: nothing more is solved, and the last event says it stopped", async () => {
    const events: StudioTreeEvent[] = [];
    const controller = new AbortController();
    const watch = new StudioTreeWatch({ prefix: "cancel", signal: controller.signal, emit: (event) => events.push(event) });
    const context = { runTree: (goal: string, options: VerifiedTaskTreeOptions) => watch.run(goal, options), signal: controller.signal };
    const running = (tree as StudioTreeEntryDefinition).run({ version: "2.4.0" }, context);
    // During the root's first solve (ROOT_MS), before the tree has split.
    setTimeout(() => controller.abort(new Error("cancelled by the test")), ROOT_MS / 3);
    await expect(running).rejects.toThrow("cancelled by the test");
    expect(events.map((event) => event.kind)).toEqual(["enter", "solve", "end"]);
    expect(events.at(-1)).toMatchObject({ verified: false, reason: "the tree stopped: cancelled by the test", changes: [] });
  });

  it("a cancel ends a tree run at once; nothing is logged for it afterwards", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-w13-cancel-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const { client } = await serve(dir);
    const started = await client.run({ entry: "tree", input: { version: "2.4.0" } }, { background: true });
    await new Promise((resolve) => setTimeout(resolve, ROOT_MS / 3));
    expect((await client.cancel(started.id)).status).toBe("cancelled");
    const logged = await treeEvents(client, started.id);
    expect(logged.map((event) => [event.kind, event.node?.depth])).toEqual([["enter", 0], ["solve", 0]]);
    // The abandoned solve returns after ROOT_MS; the tree then stops at its next port call, and the run's log stays as it was.
    await new Promise((resolve) => setTimeout(resolve, ROOT_MS + 200));
    expect(await treeEvents(client, started.id)).toEqual(logged);
    expect((await client.getRun(started.id)).status).toBe("cancelled");
  });

  it("the entry runs as input -> tree -> result, and its graph and tool are declared", () => {
    const body = treeEntryKind.load(tree, { module: { tree }, where: "./entries/tree.ts#tree" });
    expect(body.workflow?.nodes.map((node) => [node.id, node.kind])).toEqual([["input", "input"], ["tree", "tool"], ["result", "output"]]);
    expect(body.tools.map((item) => item.name)).toEqual(["omega_task_tree"]);
    expect(treeEntryKind.matches({ kind: "tree", run: async () => undefined })).toBe(false);
  });
});
