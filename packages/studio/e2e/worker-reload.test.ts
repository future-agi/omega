// W4 acceptance, end to end at the API: the BUILT `omega dev` CLI as a real OS process on a copy of the Studio
// fixture project, with its real worker process (killed with SIGKILL, restarted on file edits) and its real
// SQLite dev store. `guarded` and `router` use function models (deterministic) from @omega/core/testing:
// scripted replies after a fixed delay. Nothing else is faked; nothing reaches a non-loopback host.
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, fixtureCopy, followDev, killDevs, poll, removeTempDirs, repo, startDev, tempDir, type Dev } from "./dev-cli.js";

const MARKER = "[internal-ref:7f3a]";
const GUARDED_INPUT = "Where is order A-1001?";

const step = (run: any, nodeId: string) => run.steps.find((item: any) => item.nodeId === nodeId);
const workerOf = async (dev: Dev) => (await dev.client.info()).worker!;
const edit = (file: string, from: string | RegExp, to: string) => {
  const source = readFileSync(file, "utf8");
  const next = source.replace(from, to);
  expect(next, `${file} changed`).not.toBe(source);
  writeFileSync(file, next);
};

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

describe("omega dev worker process (built CLI; function models (deterministic))", () => {
  it("fake-detector (function model, deterministic): SIGKILL of the worker during guarded's answer keeps the parent, its token and the thread; " +
    "the run is interrupted; Continue completes in a different worker PID (info) with lookup_order and the strip-marker guardrail", async () => {
    const project = await fixtureCopy("kill");
    const dev = await startDev(project);
    const dev$ = followDev(dev);
    const first = await workerOf(dev);
    expect(first).toMatchObject({ state: "ready", generation: 1, typescript: "strip-types" });
    expect(first.pid).not.toBe(dev.pid);
    const thread = await dev.client.createThread({ entryId: "guarded", name: "kill -9" });
    const started = await dev.client.runOnThread(thread.id, { input: GUARDED_INPUT }, { background: true });
    // The input step is checkpointed and answer (2 s) is running: kill the worker now.
    const atAnswer = await poll(() => dev.client.getRun(started.id), (run) => run.checkpoints.length > 0, "the first checkpoint");
    expect(atAnswer.status).toBe("running");
    expect(atAnswer.steps.map((item) => item.nodeId)).toEqual(["input"]);
    process.kill(first.pid!, "SIGKILL");
    const interrupted = await poll(() => dev.client.getRun(started.id), (run) => run.status === "interrupted", "interrupted");
    expect(interrupted.lastCheckpointId).toBe(atAnswer.checkpoints.at(-1)!.id);
    expect(interrupted.steps.map((item) => item.nodeId)).toEqual(["input"]);
    // The parent never stopped: same process, same token, same thread.
    expect(() => process.kill(dev.pid, 0)).not.toThrow();
    const second = await poll(() => workerOf(dev), (worker) => worker.state === "ready" && worker.pid !== first.pid, "the next worker");
    expect(second.generation).toBe(2);
    expect((await dev.client.getThread(thread.id))).toMatchObject({ id: thread.id, status: "interrupted", lastRunId: started.id });
    const done = await dev.client.continueRun(started.id, { checkpointId: interrupted.lastCheckpointId! });
    expect(done.status).toBe("succeeded");
    expect(step(done, "lookup").output).toMatchObject({ name: "lookup_order", ok: true, content: { orderId: "A-1001", servedByPid: second.pid } });
    expect(step(done, "answer").output.guardrails[0]).toMatchObject({ guardrailId: "strip-marker", action: "redacted" });
    expect(step(done, "answer").output.content).toBe("Order A-1001 ships tomorrow.");
    expect(JSON.stringify(done)).not.toContain(MARKER);
    expect((await workerOf(dev)).pid).toBe(second.pid);
    expect((await dev.client.threadRuns(thread.id)).runs.map((run) => run.id)).toEqual([started.id]);
    await poll(() => dev$.events.map((event) => event.kind), (kinds) => kinds.includes("studio.worker.reloaded"), "the restart events");
    expect(dev$.events[0]).toMatchObject({ kind: "studio.worker.exited", pid: first.pid, signal: "SIGKILL", inFlight: 1 });
    expect(dev$.events[1]).toMatchObject({ kind: "studio.worker.reloaded", reason: "crash", pid: second.pid, changedEntries: [] });
    expect(dev.stdout().match(/^Open http:\/\/127\.0\.0\.1:\d+\/(?:#t=|$)/gm)).toHaveLength(1); // one start listing, none on a worker reload
    dev$.stop();
  }, 60_000);

  it("function model (deterministic): editing router restarts only the worker; studio.worker.reloaded names it; the thread survives; " +
    "the old run ran on an older graph; renaming fast to fast2 makes its checkpoints say Can't fork: node `fast` no longer exists", async () => {
    const project = await fixtureCopy("edit");
    const dev = await startDev(project);
    const dev$ = followDev(dev);
    const before = await workerOf(dev);
    const thread = await dev.client.createThread({ entryId: "router" });
    const old = await dev.client.runOnThread(thread.id, { input: { question: "Which lane?" } });
    expect(old.status).toBe("succeeded");
    expect((await dev.client.runDrift(old.id))).toMatchObject({ graph: "current", basis: "recorded", label: null });
    const routerFile = path.join(project, "entries", "router.ts");
    edit(routerFile, 'decisionStep("fast", { label: "Fast lane" })', 'decisionStep("fast", { label: "Express lane" })');
    const reloaded = await poll(() => dev$.events.find((event) => event.kind === "studio.worker.reloaded"), (event) => event !== undefined, "reloaded");
    expect(reloaded).toMatchObject({ reason: "files", generation: 2, changedEntries: ["router"] });
    expect(dev$.events.find((event) => event.kind === "studio.worker.reloading")).toMatchObject({ files: ["entries/router.ts"], inFlight: 0 });
    const after = await workerOf(dev);
    expect(after.pid).not.toBe(before.pid);
    expect(() => process.kill(dev.pid, 0)).not.toThrow();
    expect((await dev.client.entries()).entries.find((entry) => entry.id === "router")!.fingerprint)
      .toBe((reloaded as { fingerprints: Record<string, string> }).fingerprints.router);
    expect((await dev.client.getThread(thread.id))).toMatchObject({ id: thread.id, runCount: 1, lastRunId: old.id });
    const olderGraph = await dev.client.runDrift(old.id);
    expect(olderGraph).toMatchObject({
      graph: "older", changedNodes: ["fast"], removedNodes: [], addedNodes: [], label: "Ran on an older graph · 1 node changed"
    });
    for (const checkpoint of olderGraph.checkpoints) {
      expect(checkpoint).toMatchObject({ forkable: "warn", reason: "Code changed since this run · 1 node", nodes: ["fast"] });
    }
    // The thread runs on the new code, and that run is current.
    const next = await dev.client.runOnThread(thread.id, { input: { question: "Again?" } });
    expect(next.status).toBe("succeeded");
    expect((await dev.client.runDrift(next.id)).graph).toBe("current");
    // Rename fast to fast2 (its node and both its edges).
    edit(routerFile, /"fast"/g, '"fast2"');
    await poll(() => dev$.events.filter((event) => event.kind === "studio.worker.reloaded").length, (count) => count === 2, "the second reload");
    const renamed = await dev.client.runDrift(next.id);
    expect(renamed).toMatchObject({ graph: "older", removedNodes: ["fast"], addedNodes: ["fast2"] });
    const byCheckpoint = new Map(renamed.checkpoints.map((checkpoint) => [checkpoint.checkpointId, checkpoint]));
    const nextRun = await dev.client.getRun(next.id);
    for (const checkpoint of nextRun.checkpoints) {
      const drift = byCheckpoint.get(checkpoint.id)!;
      const relies = [...checkpoint.completedNodeIds, ...checkpoint.nextNodeIds, ...Object.keys((checkpoint.state as any).nodes ?? {})].includes("fast");
      if (relies) expect(drift).toMatchObject({ forkable: "blocked", reason: "Can't fork: node `fast` no longer exists", nodes: ["fast"] });
      else expect(drift.forkable).toBe("warn");
    }
    expect(renamed.checkpoints.filter((checkpoint) => checkpoint.forkable === "blocked").length).toBeGreaterThanOrEqual(2);
    const third = await dev.client.runOnThread(thread.id, { input: { question: "Renamed?" } });
    expect(third.steps.map((item) => item.nodeId)).toContain("fast2");
    expect(dev.stdout()).toContain("Reloading: entries/router.ts changed");
    expect(dev.stdout().match(/^Open http:\/\/127\.0\.0\.1:\d+\/(?:#t=|$)/gm)).toHaveLength(1); // one start listing, none on a plain reload
    dev$.stop();
  }, 90_000);

  it("--inspect=0 starts the worker with the Node inspector on 127.0.0.1; /json/list on its port lists the worker target", async () => {
    const project = await fixtureCopy("inspect");
    const dev = await startDev(project, ["--inspect=0"]);
    const worker = await workerOf(dev);
    const inspector = new URL(worker.inspector!);
    expect(inspector.protocol).toBe("ws:");
    expect(inspector.hostname).toBe("127.0.0.1");
    const targets = await (await fetch(`http://127.0.0.1:${inspector.port}/json/list`)).json() as Array<Record<string, string>>;
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ type: "node", webSocketDebuggerUrl: worker.inspector });
    expect(targets[0]!.url).toMatch(/worker-main\.js$/);
    expect(dev.stdout()).toContain(`Debugger: ${worker.inspector}`);
    // The worker that runs entries is the one being debugged: a run's tool reports its pid.
    const run = await dev.client.run({ entry: "guarded", input: GUARDED_INPUT });
    expect(step(run, "lookup").output.content.servedByPid).toBe(worker.pid);
  }, 60_000);

  it("a syntax error in one entry is that entry's load error (with its file and line); the other entries keep running; fixing it reloads it", async () => {
    const project = await fixtureCopy("syntax");
    const dev = await startDev(project);
    const dev$ = followDev(dev);
    const nestedFile = path.join(project, "entries", "nested.ts");
    const source = readFileSync(nestedFile, "utf8");
    const line = source.split("\n").length + 1;
    writeFileSync(nestedFile, `${source}\nexport const unfinished = {\n`);
    await poll(() => dev$.events.filter((event) => event.kind === "studio.worker.reloaded").length, (count) => count === 1, "the reload");
    const nested = await dev.client.entry("nested");
    expect(nested.status).toBe("error");
    expect(nested.loadError!.code).toBe("module_failed");
    expect(nested.loadError!.message).toMatch(new RegExp(`^Entry "nested": \\./entries/nested\\.ts:${line} has a syntax error: `));
    expect(nested.loadError!.hint).toBe("Fix it and save; Studio reloads on its own.");
    expect((await dev.client.entries()).entries.filter((entry) => entry.status === "error").map((entry) => entry.id).sort()).toEqual(["broken", "nested"]);
    const run = await dev.client.run({ entry: "router", input: { question: "Still running?" } });
    expect(run.status).toBe("succeeded");
    writeFileSync(nestedFile, source);
    await poll(() => dev$.events.filter((event) => event.kind === "studio.worker.reloaded").length, (count) => count === 2, "the fix");
    expect((await dev.client.entry("nested")).status).toBe("ready");
    dev$.stop();
  }, 60_000);

  // Ledger L06 (main 11-05): the worker never starts with a loader preload, so a project's tsx is advice only and
  // TypeScript loads with Node's type stripping. Non-erasable TypeScript (an enum) gets one plain error naming the file.
  it("TypeScript: an enum gets one plain type-stripping error naming the file, with or without tsx; a worker without type stripping is refused at launch", async () => {
    const dir = await tempDir("tsx");
    const project = path.join(dir, "project");
    mkdirSync(path.join(project, "entries"), { recursive: true });
    mkdirSync(path.join(project, "node_modules"), { recursive: true });
    symlinkSync(path.join(repo, "node_modules", ".pnpm", "tsx@4.22.3", "node_modules", "tsx"), path.join(project, "node_modules", "tsx"), "dir");
    writeFileSync(path.join(project, "entries", "lanes.ts"), [
      "enum Lane { Only = \"only\" }",
      "export const workflow = { id: \"lanes\", name: \"Lanes\", nodes: [{ id: \"input\", kind: \"input\" }, { id: Lane.Only, kind: \"output\" }],",
      "  edges: [{ id: \"input-only\", source: \"input\", target: Lane.Only }] };", ""
    ].join("\n"));
    writeFileSync(path.join(project, "omega.studio.json"), JSON.stringify({
      name: "tsx-project", entries: [{ id: "lanes", kind: "workflow", module: "./entries/lanes.ts", export: "workflow" }]
    }));
    const manifest = { name: "tsx-project", private: true, type: "module" };
    writeFileSync(path.join(project, "package.json"), JSON.stringify({ ...manifest, devDependencies: { tsx: "4.22.3" } }));
    const withTsx = await startDev(project);
    const declared = await withTsx.client.entry("lanes");
    expect(declared.status).toBe("error");
    expect(declared.loadError!.message).toContain("./entries/lanes.ts");
    expect(declared.loadError!.message).toContain("Studio runs TypeScript with Node's type stripping; enums and namespaces aren't supported. Use const objects or a JS build step.");
    withTsx.child.kill("SIGTERM");
    await withTsx.exited;
    writeFileSync(path.join(project, "package.json"), JSON.stringify(manifest));
    const stripping = await startDev(project);
    expect((await workerOf(stripping)).typescript).toBe("strip-types");
    const refused = await stripping.client.entry("lanes");
    expect(refused.loadError!.message).toBe(
      'Entry "lanes": ./entries/lanes.ts:1 uses TypeScript that Node\'s type stripping cannot run: TypeScript enum is not supported in strip-only mode.');
    expect(refused.loadError!.hint).toBe("Use const objects or a JS build step.");
    stripping.child.kill("SIGTERM");
    await stripping.exited;
    // Turning type stripping off is a startup option outside the one flag table: omega dev refuses the worker launch.
    await expect(startDev(project, [], { NODE_OPTIONS: "--no-experimental-strip-types" })).rejects.toThrow(/Studio refused to start its worker: --no-experimental-strip-types/);
  }, 90_000);
});
