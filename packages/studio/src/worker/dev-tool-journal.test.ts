// omega dev keeps a tool journal by itself: a call that was cut off in the middle is not sent again by Continue, and is sent
// again when a person runs its step again. The effects are counted from what the project's own tool writes (begin and end).
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { sweepStudioDevToolJournal } from "../store/dev-tool-journal-sweep.js";
import { studioDevToolJournalDir, useStudioDevToolJournal } from "./dev-tool-journal.js";
import { StudioWorkerHost } from "./host.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function folder(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "studio-dev-journal-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const PROJECT = `
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createOmega, defineTool, setDefaultToolJournal, InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import { functionModel } from "@omega/core/testing";
if (process.env.OWN_JOURNAL === "1") setDefaultToolJournal({ store: new InMemoryOmegaDurableTaskJournalStore(), runId: "own" });
const here = (name) => path.join(import.meta.dirname, name);
const pay = defineTool({
  name: "pay", description: "Pays one person.",
  inputSchema: { type: "object", properties: { who: { type: "string" } }, required: ["who"], additionalProperties: false },
  async execute({ who }) {
    appendFileSync(here("effects.log"), "begin " + who + "\\n");
    while (existsSync(here("hold-" + who))) await new Promise((done) => setTimeout(done, 20));
    appendFileSync(here("effects.log"), "end " + who + "\\n");
    return { paid: who };
  }
});
const model = functionModel({ id: "clerk-model", respond: (request) => request.messages.some((message) => message.role === "tool")
  ? "paid" : { toolCalls: [{ id: "call-ben", name: "pay", arguments: { who: "ben" } }] } });
export const app = createOmega({ tools: [pay], providers: [model], agents: [{ id: "clerk", name: "Clerk", instructions: "Pay.", model: "clerk-model", tools: ["pay"] }] });
export const byAgent = { id: "by-agent", name: "By agent", nodes: [{ id: "input", kind: "input" }, { id: "clerk", kind: "agent", config: { agentId: "clerk" } }, { id: "output", kind: "output" }],
  edges: [["input", "clerk"], ["clerk", "output"]].map(([source, target]) => ({ id: source + "-" + target, source, target })) };
const step = (who) => ({ id: "pay-" + who, kind: "tool", label: "Pay " + who, config: { tool: "pay", arguments: { who } } });
export const workflow = { id: "payday", name: "Payday", nodes: [{ id: "input", kind: "input" }, step("ann"), step("ben"), { id: "output", kind: "output" }],
  edges: [["input", "pay-ann"], ["pay-ann", "pay-ben"], ["pay-ben", "output"]].map(([source, target]) => ({ id: source + "-" + target, source, target })) };
export const asked = { id: "asked", name: "Asked", nodes: [{ id: "input", kind: "input" }, { id: "ok", kind: "approval", config: { approvalId: "ok" } }, step("ann"), { id: "output", kind: "output" }],
  edges: [["input", "ok"], ["ok", "pay-ann"], ["pay-ann", "output"]].map(([source, target]) => ({ id: source + "-" + target, source, target })) };
`;

async function dev(env: Record<string, string> = {}) {
  const root = folder();
  mkdirSync(path.join(root, "node_modules", "@omega"), { recursive: true });
  symlinkSync(
    fileURLToPath(new URL("../../../core", import.meta.url)),
    path.join(root, "node_modules", "@omega", "core"),
    "junction",
  );
  writeFileSync(path.join(root, "payday.mjs"), PROJECT);
  writeFileSync(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      entries: [
        { id: "payday", kind: "workflow", module: "./payday.mjs", export: "workflow" },
        { id: "asked", kind: "workflow", module: "./payday.mjs", export: "asked" },
        { id: "by-agent", kind: "workflow", module: "./payday.mjs", export: "byAgent" },
      ],
    }),
  );
  writeFileSync(path.join(root, "effects.log"), "");
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] },
    env: {
      PATH: path.dirname(process.execPath),
      HOME: root,
      TMPDIR: root,
      LANG: "C",
      LC_ALL: "C",
      ...env,
    },
  });
  cleanups.push(() => host.close());
  const devStore = await StudioDevStore.open({
    location: path.join(root, ".omega", "studio", "studio.sqlite"),
  });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const effects = () => readFileSync(path.join(root, "effects.log"), "utf8").trim().split("\n");
  const count = (line: string) => effects().filter((item) => item === line).length;
  const until = (check: () => unknown) =>
    vi.waitFor(
      async () => {
        expect(await check()).toBeTruthy();
      },
      { timeout: 30_000, interval: 25 },
    );
  return {
    root,
    client,
    count,
    effects,
    until,
    hold: (who: string) => writeFileSync(path.join(root, `hold-${who}`), ""),
    release: (who: string) => rmSync(path.join(root, `hold-${who}`), { force: true }),
    /** A hard kill of the process that runs the project's code; the host starts the next one. */
    async kill(runId: string): Promise<StudioRunView> {
      const pid = host.info().pid!;
      process.kill(pid, "SIGKILL");
      await until(() => host.info().state === "ready" && host.info().pid !== pid);
      await until(async () => (await client.getRun(runId)).status === "interrupted");
      return client.getRun(runId);
    },
  };
}

const failure = (view: StudioRunView) => view.steps.find((step) => step.status === "failed")?.error;

describe("the tool journal of omega dev", () => {
  it("does not send a call again that was cut off in the middle, until a person runs its step again", async () => {
    const page = await dev();
    page.hold("ben");
    const thread = await page.client.createThread({ entryId: "payday" });
    const run = await page.client.runOnThread(thread.id, { input: "go" }, { background: true });
    await page.until(() => page.count("begin ben") === 1);
    const cut = await page.kill(run.id);
    // The run's own checkpoint says that its calls are kept: by it the page leaves its question out.
    expect(cut.checkpoints.at(-1)!.state.toolJournalRunId).toEqual(expect.any(String));
    const stopped = await page.client.continueRun(run.id);
    expect(stopped.status).toBe("failed");
    expect(failure(stopped)).toMatch(
      /^Durable tool step \S+ is started; its external effect is indeterminate/,
    );
    expect(page.effects()).toEqual(["begin ann", "end ann", "begin ben"]);

    // Retry this step: a run of its own, whose own call is kept too, from its first step on.
    const before = cut.checkpoints.filter((item) => item.nextNodeIds.includes("pay-ben")).at(-1)!;
    const retry = await page.client.fork(run.id, { checkpointId: before.id }, { background: true });
    await page.until(() => page.count("begin ben") === 2);
    await page.kill(retry.run.id);
    expect(failure(await page.client.continueRun(retry.run.id))).toMatch(
      /is started; its external effect is indeterminate/,
    );
    expect(page.count("begin ben")).toBe(2);

    page.release("ben");
    const done = await page.client.fork(run.id, { checkpointId: before.id });
    expect(done.run.status).toBe("succeeded");
    expect(page.effects()).toEqual([
      "begin ann",
      "end ann",
      "begin ben",
      "begin ben",
      "begin ben",
      "end ben",
    ]);

    expect((await page.client.entry("payday")).toolJournal).toBe("default");
    const files = readdirSync(studioDevToolJournalDir(page.root));
    expect(files.some((name) => /^tool-journal-.*\.json$/.test(name))).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(studioDevToolJournalDir(page.root)).mode & 0o777).toBe(0o700);
  }, 120_000);

  it("does not send an agent's call again either, until a person runs its step again", async () => {
    const page = await dev();
    page.hold("ben");
    const thread = await page.client.createThread({ entryId: "by-agent" });
    const run = await page.client.runOnThread(thread.id, { input: "go" }, { background: true });
    await page.until(() => page.count("begin ben") === 1);
    const cut = await page.kill(run.id);
    page.release("ben");
    const stopped = await page.client.continueRun(run.id);
    expect(page.effects()).toEqual(["begin ben"]);
    expect(stopped.status).toBe("failed");
    expect(failure(stopped)).toMatch(
      /^Durable tool step \S+ is started; its external effect is indeterminate/,
    );
    const before = cut.checkpoints.filter((item) => item.nextNodeIds.includes("clerk")).at(-1)!;
    expect((await page.client.fork(run.id, { checkpointId: before.id })).run.status).toBe(
      "succeeded",
    );
    expect(page.effects()).toEqual(["begin ben", "begin ben", "end ben"]);
  }, 60_000);

  it("runs a step again that a person replays, in place of answering it with the old result", async () => {
    const page = await dev();
    const thread = await page.client.createThread({ entryId: "payday" });
    const run = await page.client.runOnThread(thread.id, { input: "go" });
    const before = run.checkpoints.find((item) => item.nextNodeIds.includes("pay-ben"))!;
    expect((await page.client.fork(run.id, { checkpointId: before.id })).run.status).toBe(
      "succeeded",
    );
    expect(page.effects()).toEqual([
      "begin ann",
      "end ann",
      "begin ben",
      "end ben",
      "begin ben",
      "end ben",
    ]);
  }, 60_000);

  it("sends the call of a copied chat too, when its own question is answered", async () => {
    const page = await dev();
    const thread = await page.client.createThread({ entryId: "asked" });
    const run = await page.client.runOnThread(thread.id, { input: "go" });
    expect(run.status).toBe("waiting");
    const copy = await page.client.copyThread(thread.id);
    const copied = (await page.client.threadRuns(copy.id)).runs[0]!;
    for (const id of [run.id, copied.id]) {
      const { interrupts } = await listInterrupts(page.client, { runId: id });
      await resolveInterrupt(page.client, interrupts[0]!.id, { decision: "approve" });
      expect((await page.client.getRun(id)).status).toBe("succeeded");
    }
    expect(page.effects()).toEqual(["begin ann", "end ann", "begin ann", "end ann"]);
  }, 60_000);

  it("keeps none where the shell says so, and the call goes out twice", async () => {
    const page = await dev({ OMEGA_TOOL_JOURNAL_DIR: "" });
    expect((await page.client.entry("payday")).toolJournal).toBe("none");
    page.hold("ben");
    const thread = await page.client.createThread({ entryId: "payday" });
    const run = await page.client.runOnThread(thread.id, { input: "go" }, { background: true });
    await page.until(() => page.count("begin ben") === 1);
    const cut = await page.kill(run.id);
    expect(cut.checkpoints.at(-1)!.nextNodeIds).toEqual(["pay-ben"]);
    expect(Object.hasOwn(cut.checkpoints.at(-1)!.state, "toolJournalRunId")).toBe(false);
    page.release("ben");
    expect((await page.client.continueRun(run.id)).status).toBe("succeeded");
    expect(page.count("begin ben")).toBe(2);
    expect(existsSync(studioDevToolJournalDir(page.root))).toBe(false);
  }, 60_000);

  it("still loads a project that sets a journal for its process itself, and does not call one in memory kept", async () => {
    const page = await dev({ OWN_JOURNAL: "1" });
    expect(await page.client.entry("payday")).toMatchObject({
      status: "ready",
      toolJournal: "none",
    });
    const thread = await page.client.createThread({ entryId: "payday" });
    expect((await page.client.runOnThread(thread.id, { input: "go" })).status).toBe("succeeded");
    expect(readdirSync(studioDevToolJournalDir(page.root))).toEqual([]);
  }, 60_000);
});

describe("the folder of omega dev's tool journal", () => {
  it("gives way to a folder the environment names, an empty one too", () => {
    const dir = studioDevToolJournalDir(folder());
    for (const named of ["/elsewhere", ""]) {
      const env: NodeJS.ProcessEnv = { OMEGA_TOOL_JOURNAL_DIR: named };
      useStudioDevToolJournal(dir, env);
      expect(env.OMEGA_TOOL_JOURNAL_DIR).toBe(named);
    }
    expect(existsSync(dir)).toBe(false);
    const env: NodeJS.ProcessEnv = {};
    useStudioDevToolJournal(dir, env);
    expect(env.OMEGA_TOOL_JOURNAL_DIR).toBe(dir);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "is left out where it cannot be written, so that the project still runs",
    () => {
      const root = folder();
      chmodSync(root, 0o500);
      cleanups.push(() => chmodSync(root, 0o700));
      const env: NodeJS.ProcessEnv = {};
      useStudioDevToolJournal(studioDevToolJournalDir(root), env);
      expect(env.OMEGA_TOOL_JOURNAL_DIR).toBeUndefined();
    },
  );

  it("loses the files that no run can need any more, and no other", async () => {
    const dir = folder();
    const store = await StudioDevStore.open({ location: ":memory:" });
    cleanups.push(() => store.close());
    const now = new Date("2026-06-01T00:00:00Z");
    const old = (name: string, at: string) => {
      writeFileSync(path.join(dir, name), "{}\n");
      utimesSync(path.join(dir, name), new Date(at), new Date(at));
    };
    old("tool-journal-runtime.json", "2026-04-20T00:00:00Z");
    old("tool-journal-workflow-a.json", "2026-03-01T00:00:00Z");
    old("tool-journal-workflow-b.json", "2026-05-20T00:00:00Z");
    old("notes.txt", "2026-01-01T00:00:00Z");
    const run =
      store.sqlite.prepare(`INSERT INTO studio_runs (id, workflow_id, status, attempt, trace_id, created_at, started_at, updated_at, workflow_json, input_json, steps_json, checkpoints_json)
      VALUES (?, 'w', ?, 1, 't', ?, ?, ?, '{}', '{}', '[]', '[]')`);
    const at = "2026-04-01T00:00:00.000Z";
    run.run("cut-off", "interrupted", at, at, at);
    sweepStudioDevToolJournal(dir, store.sqlite, now);
    expect(readdirSync(dir).sort()).toEqual([
      "notes.txt",
      "tool-journal-runtime.json",
      "tool-journal-workflow-b.json",
    ]);
    store.sqlite.prepare("UPDATE studio_runs SET status = 'cancelled'").run();
    sweepStudioDevToolJournal(dir, store.sqlite, now);
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "tool-journal-workflow-b.json"]);
    expect(() =>
      sweepStudioDevToolJournal(path.join(dir, "missing"), store.sqlite, now),
    ).not.toThrow();
  });
});
