// Helpers that go on after their turn end with what they belong to: the emergency stop, the delete of their chat and of their run,
// and a delete that another server on the same store made. A real worker process with real programs, on each kind of store.
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createShellSubagentProfile,
  FileWorkflowRunStore,
  LocalSandbox,
  SubagentSupervisor,
} from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";
import { HELPER_LOOK_MS, helpersHere, withHelperOwner } from "./running-helpers.js";

const WORKER = fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Beats into the file that its task names, for a minute. */
const WORK = `import { appendFileSync } from "node:fs";
let task = "";
process.stdin.on("data", (part) => (task += part));
process.stdin.on("end", () => {
  const [mark] = /beat-\\w+/.exec(task);
  const beat = setInterval(() => appendFileSync(new URL(mark, import.meta.url), "."), 100);
  setTimeout(() => clearInterval(beat), 60000);
});
`;
/** Starts one helper for each message, and answers when it has started; "slowly" keeps the turn going. */
const LEAD = `import { fileURLToPath } from "node:url";
import { agent, createOmega, createShellSubagentProfile, createSubagentSessionTools, InMemoryTraceSink, SubagentSupervisor } from "@omega/core";
import { functionModel } from "@omega/core/testing";
const root = fileURLToPath(new URL(".", import.meta.url));
const trace = new InMemoryTraceSink();
const helper = createShellSubagentProfile({ id: "helper", name: "Helper", command: process.execPath, args: [root + "work.mjs"] });
const model = functionModel({ id: "scripted", respond: async (request) => {
  const at = request.messages.findLastIndex((message) => message.role === "user");
  const said = JSON.stringify(request.messages[at].content);
  if (request.messages.slice(at).some((message) => message.role === "tool")) {
    if (said.includes("slowly")) await new Promise((done) => setTimeout(done, 3000));
    return "Started.";
  }
  return { content: "", toolCalls: [{ id: "c" + at, name: "subagent_session_start", arguments: { task: /beat-\\w+/.exec(said)[0], profileId: "helper" } }] };
} });
export const lead = agent({ id: "lead", name: "Lead", instructions: "Hand on.", model: "scripted", memory: false, sandbox: { mode: "local", root },
  tools: createSubagentSessionTools({ supervisor: new SubagentSupervisor(), trace, profiles: [helper], approval: "never" }) });
export const app = createOmega({ agents: [lead], providers: [model], trace });
`;

type Kind = "SQLite" | "the project's own file store" | "PostgreSQL";
const kinds: readonly Kind[] = [
  "SQLite",
  "the project's own file store",
  ...(url === undefined ? [] : (["PostgreSQL"] as const)),
];

async function desk(kind: Kind) {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(path.join(SCRATCH, "helpers-"));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const entry = { id: "lead", kind: "agent", module: "./lead.mjs", export: "lead", label: "Lead" };
  await writeFile(path.join(root, "package.json"), '{"type":"module"}');
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [entry] }));
  await writeFile(path.join(root, "work.mjs"), WORK);
  await writeFile(path.join(root, "lead.mjs"), LEAD);
  const host = await StudioWorkerHost.start({
    target: { kind: "project", path: root },
    root,
    workerEntry: WORKER,
    typescript: { loader: "none", execArgv: [] },
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, OMEGA_TELEMETRY: "0" },
  });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const schema = `omega_helpers_${randomUUID().replaceAll("-", "")}`;
  if (kind === "PostgreSQL") cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  const open = async () => {
    const external =
      kind === "PostgreSQL" ? await openStudioRunStoreUrl(url!, { schema }) : undefined;
    if (external !== undefined) cleanups.push(() => external.close());
    const store = await StudioDevStore.open({
      location: external === undefined ? path.join(root, "studio.sqlite") : ":memory:",
      ...(kind === "the project's own file store"
        ? { runs: new FileWorkflowRunStore(path.join(root, "runs.json")) }
        : {}),
      ...(external === undefined ? {} : { runs: external.runs, runStore: external.store }),
    });
    cleanups.push(() => store.close());
    return store;
  };
  const server = await startStudioServer({ dev: host, devStore: await open() });
  cleanups.push(() => server.close());
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const beats = async (mark: string) =>
    (await readFile(path.join(root, mark), "utf8").catch(() => "")).length;
  /** Whether the helper still beats, looked at for a second. */
  const goesOn = async (mark: string) => {
    const before = await beats(mark);
    await new Promise((done) => setTimeout(done, 1000));
    return (await beats(mark)) > before;
  };
  const begun = (mark: string) =>
    vi.waitFor(async () => expect(await beats(mark)).toBeGreaterThan(1), 15_000);
  /** A chat whose one turn has ended while its helper goes on. */
  const chat = async (mark: string) => {
    const thread = await api.createThread({ entryId: "lead" });
    const turn = await api.sendChatMessage(thread.id, { message: mark, after: null });
    expect(turn.status).toBe("succeeded");
    await begun(mark);
    expect(await goesOn(mark), "after its turn").toBe(true);
    return { threadId: thread.id, runId: turn.id };
  };
  const stop = (cancelInFlight: boolean) =>
    api.send<{ status: string; stopped: unknown }>("POST", "/studio/v1/deployment/stop", {
      cancelInFlight,
    });
  const step = host.project.entries[0]!.body!.workflow!.nodes.find(
    (node) => node.kind === "agent",
  )!.id;
  return { api, chat, begun, goesOn, stop, open, step };
}

describe.each(kinds)("helpers that go on after their turn, on %s", (kind) => {
  it("end when the deployment is stopped with its running work, also one whose turn still runs", async () => {
    const { api, chat, begun, goesOn, stop } = await desk(kind);
    await chat("beat-one");
    const busy = await api.createThread({ entryId: "lead" });
    await api.sendChatMessage(
      busy.id,
      { message: "beat-two slowly", after: null },
      { background: true },
    );
    await begun("beat-two");
    await stop(true);
    expect([await goesOn("beat-one"), await goesOn("beat-two")]).toEqual([false, false]);
  }, 60_000);

  it("go on over a stop that lets running work end", async () => {
    const { chat, goesOn, stop } = await desk(kind);
    await chat("beat-one");
    await stop(false);
    expect(await goesOn("beat-one")).toBe(true);
  }, 60_000);

  it("end when their chat is deleted, and no other chat's do", async () => {
    const { api, chat, goesOn } = await desk(kind);
    const one = await chat("beat-one");
    await chat("beat-two");
    await api.deleteThread(one.threadId);
    expect([await goesOn("beat-one"), await goesOn("beat-two")]).toEqual([false, true]);
  }, 60_000);

  it("end when another server on the store deletes their chat", async () => {
    const { chat, goesOn, open } = await desk(kind);
    const { threadId, runId } = await chat("beat-one");
    await new Promise((done) => setTimeout(done, HELPER_LOOK_MS)); // This server has seen whose helper it is.
    const other = await open();
    if (other.runStoreExternal) {
      await other.records.deletion!.deleteThread({
        threadId,
        deletedAt: new Date().toISOString(),
        check: () => {},
      });
    } else {
      other.deleteRuns([runId]);
      other.threads.unlinkThread(threadId);
      other.threads.delete(threadId);
    }
    await vi.waitFor(async () => expect(await goesOn("beat-one")).toBe(false), 12_000);
  }, 60_000);
});

it("a run's helper ends when that run is deleted, not the chat's others", async () => {
  const { api, chat, begun, goesOn } = await desk("SQLite");
  const { threadId, runId } = await chat("beat-one");
  const next = await api.sendChatMessage(threadId, { message: "beat-two", after: runId });
  await begun("beat-two");
  await api.deleteRun(next.id);
  expect([await goesOn("beat-one"), await goesOn("beat-two")]).toEqual([true, false]);
}, 60_000);

it("the helper of a run that went on after a pause belongs to that run", async () => {
  const { api, begun, goesOn, step } = await desk("SQLite");
  const paused = await api.run({
    entry: "lead",
    input: { message: "beat-one" },
    breakpoints: { before: [step] },
  });
  expect(paused.status).not.toBe("succeeded");
  const done = await api.send<{ id: string; status: string }>(
    "POST",
    `/studio/v1/runs/${paused.id}/continue`,
    { breakpoints: {} },
  );
  expect(done).toMatchObject({ id: paused.id, status: "succeeded" });
  await begun("beat-one");
  await new Promise((resolve) => setTimeout(resolve, HELPER_LOOK_MS + 1000)); // Its server does not take it for a deleted run's.
  expect(await goesOn("beat-one")).toBe(true);
  await api.deleteRun(paused.id);
  expect(await goesOn("beat-one")).toBe(false);
}, 60_000);

it("in one process, a server ends its own helpers, not those of another server or of no Studio run", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "omega-helpers-here-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const supervisor = new SubagentSupervisor();
  const args = ["-e", "setTimeout(() => {}, 60000)"];
  const profile = createShellSubagentProfile({
    id: "helper",
    name: "Helper",
    command: process.execPath,
    args,
  });
  const start = () =>
    supervisor.start({
      task: "Work.",
      profile,
      sandbox: new LocalSandbox({ mode: "local", root }),
    });
  const mine = await withHelperOwner({ runId: "run-1", server: "mine" }, start);
  const other = await withHelperOwner({ runId: "run-2", server: "other" }, start);
  const nobody = await start();
  const status = async () => {
    const all = await supervisor.list();
    return [mine, other, nobody].map(({ id }) => all.find((one) => one.id === id)!.status);
  };
  expect(await helpersHere([], new Set(["mine"]))).toEqual(["run-1"]);
  expect(await helpersHere("all", new Set(["mine"]))).toEqual([]);
  expect(await status()).toEqual(["cancelled", "running", "running"]);
  expect(await helpersHere(["run-2"])).toEqual([]);
  expect(await status()).toEqual(["cancelled", "cancelled", "running"]);
  await supervisor.cancel(nobody.id);
  await supervisor.wait(nobody.id);
}, 30_000);
