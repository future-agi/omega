// How a turn ends decides what becomes of the subagent sessions it started: after one that ended well they go on, one that was
// stopped, failed or met a limit ends them. And while they go on, the next turns of the same chat count them. Real programs.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  createOmega,
  createShellSubagentProfile,
  createSubagentSessionTools,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  LocalSandbox,
  outputStep,
  SubagentSupervisor,
  type AgentSpec,
  type JsonObject,
  type ModelResponse,
  type OmegaAppOptions,
  type RunInput,
  type SubagentSupervisorOptions,
} from "./index.js";
import { noteRunSandbox, noteTurnEnded } from "./shell-background-jobs.js";
import { functionModel } from "./testing.js";

const posix = process.platform !== "win32";
let root = "";
let marker = "";
let supervisors: SubagentSupervisor[] = [];
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-turn-end-"));
  marker = `omega-helper-${path.basename(root)}`;
});
afterEach(async () => {
  for (const supervisor of supervisors.splice(0))
    for (const { id, status } of await supervisor.list())
      if (status === "running") {
        await supervisor.cancel(id);
        await supervisor.wait(id);
      }
  await rm(root, { recursive: true, force: true });
});

/** How many programs carry this test's marker. */
const programs = () =>
  spawnSync("ps", ["-axo", "args="], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((line) => line.includes(marker) && !/\bps\b/.test(line)).length;
const nap = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** An app whose agent starts `starts` helpers of a minute each, says so to `started`, and then does `then`. */
function desk(
  then: (signal: AbortSignal | undefined) => Promise<ModelResponse>,
  options: {
    readonly starts?: number;
    readonly supervisor?: SubagentSupervisorOptions;
    readonly lead?: Partial<AgentSpec>;
    /** What the first answer calls, instead of a helper's start. */
    readonly call?: { readonly name: string; readonly arguments: JsonObject };
    readonly app?: Partial<OmegaAppOptions>;
  } = {},
) {
  const trace = new InMemoryTraceSink();
  const supervisor = new SubagentSupervisor(options.supervisor);
  supervisors.push(supervisor);
  const helper = createShellSubagentProfile({
    id: "helper",
    name: "Helper",
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)", marker],
  });
  let started = () => {};
  const began = new Promise<void>((done) => (started = done));
  const model = functionModel({
    id: "scripted",
    respond: async (request) => {
      if (!request.messages.some((message) => message.role === "tool"))
        return {
          content: "",
          toolCalls: Array.from({ length: options.starts ?? 1 }, (_, n) => ({
            id: `c${n}`,
            name: "subagent_session_start",
            arguments: { task: "Work.", profileId: "helper" },
            ...options.call,
          })),
        };
      await nap(700); // The helper's program runs by then.
      started();
      return await then(request.signal);
    },
  });
  const lead = agent({
    id: "lead",
    name: "Lead",
    instructions: "Hand on.",
    model: "scripted",
    memory: false,
    sandbox: { mode: "local", root },
    tools: createSubagentSessionTools({ supervisor, trace, profiles: [helper], approval: "never" }),
    ...options.lead,
  });
  const app = createOmega({ agents: [lead], providers: [model], trace, ...options.app });
  const run = (input: Omit<RunInput, "input"> = {}) => app.run("lead", { input: "go", ...input });
  return { app, lead, run, trace, supervisor, began };
}
const answer = async (): Promise<ModelResponse> => ({ content: "Started." });
const slowly = async (signal: AbortSignal | undefined): Promise<ModelResponse> => {
  await new Promise((done) => {
    const timer = setTimeout(done, 20_000);
    signal?.addEventListener("abort", () => (clearTimeout(timer), done(undefined)));
  });
  return { content: "Late." };
};

/** The desk's one helper was ended with its turn, and says so. */
async function endedWithItsTurn({
  supervisor,
  trace,
}: Pick<ReturnType<typeof desk>, "supervisor" | "trace">) {
  if (posix) expect(programs(), "at the turn's end").toBe(0);
  const [session] = await supervisor.list();
  expect(await supervisor.wait(session!.id)).toMatchObject({
    status: "cancelled",
    result: { cancelled: true, summary: "Subagent helper: Stopped because the turn ended." },
  });
  expect(trace.events.filter(({ kind }) => kind === "subagent.cancelled")).toMatchObject([
    { data: { code: "turn_ended", message: "Stopped because the turn ended." } },
  ]);
}

describe("a turn that did not end well ends the helpers it started", () => {
  it("when its person stops it", async () => {
    const stop = new AbortController();
    const one = desk(slowly);
    const turn = one.run({ signal: stop.signal }).then(
      () => "ended",
      () => "stopped",
    );
    await one.began;
    if (posix) expect(programs()).toBe(1);
    stop.abort(new Error("Stop."));
    expect(await turn).toBe("stopped");
    await endedWithItsTurn(one);
  }, 30_000);

  it("when it fails", async () => {
    const one = desk(async () => {
      throw new Error("The provider is gone.");
    });
    await expect(one.run()).rejects.toThrow();
    await endedWithItsTurn(one);
  }, 60_000);

  it("when it meets its limit of model calls, though it has an answer", async () => {
    const one = desk(answer, { app: { maxTurns: 1 } });
    const output = await one.run();
    expect(output.stopReason).toBe("turn_limit");
    await endedWithItsTurn(one);
  }, 30_000);

  it("when a workflow is stopped in a step after the one that started them", async () => {
    const stop = new AbortController();
    let second = () => {};
    const reached = new Promise<void>((done) => (second = done));
    const later = functionModel({
      id: "later",
      respond: (request) => (second(), slowly(request.signal)),
    });
    const one = desk(answer);
    const writer = agent({
      id: "writer",
      name: "Writer",
      instructions: "Write.",
      model: "later",
      memory: false,
    });
    const workflow = defineWorkflow({
      id: "desk",
      name: "Desk",
      steps: [
        inputStep("in"),
        agentStep("first", one.lead),
        agentStep("second", writer),
        outputStep("out"),
      ],
    });
    one.app.providers.register(later);
    const turn = one.app.runWorkflow(workflow, "go", { signal: stop.signal });
    await reached;
    if (posix) expect(programs(), "the first step ended well").toBe(1);
    stop.abort(new Error("Stop."));
    expect((await turn).status).toBe("failed");
    await endedWithItsTurn(one);
  }, 30_000);
});

it("a workflow that ended well lets them go on", async () => {
  const one = desk(answer);
  const workflow = defineWorkflow({
    id: "desk",
    name: "Desk",
    steps: [inputStep("in"), agentStep("first", one.lead), outputStep("out")],
  });
  expect((await one.app.runWorkflow(workflow, "go")).status).toBe("succeeded");
  if (posix) expect(programs()).toBe(1);
  expect((await one.supervisor.list()).map(({ status }) => status)).toEqual(["running"]);
}, 30_000);

it("one that is started when its turn has ended does not run", async () => {
  const sandbox = new LocalSandbox({ mode: "local", root });
  noteRunSandbox(sandbox);
  noteTurnEnded(sandbox);
  const supervisor = new SubagentSupervisor();
  const profile = createShellSubagentProfile({
    id: "helper",
    name: "Helper",
    command: process.execPath,
    args: ["-e", "setTimeout(() => {}, 60000)", marker],
  });
  const { id } = await supervisor.start({ task: "Work.", profile, sandbox });
  expect(await supervisor.wait(id)).toMatchObject({
    status: "cancelled",
    result: { summary: "Subagent helper: Stopped because the turn ended." },
  });
  if (posix) expect(programs()).toBe(0);
}, 30_000);

describe("the most helpers at once", () => {
  const codes = async (supervisor: SubagentSupervisor) =>
    (await supervisor.list()).map(({ status, error }) => error ?? status);

  it("counts those of the chat's earlier turns", async () => {
    const { run, supervisor } = desk(answer, { starts: 3, supervisor: { maxConcurrent: 2 } });
    for (let turn = 0; turn < 3; turn += 1) {
      await run({ sessionId: "a-chat" });
      if (posix) expect(programs(), `after turn ${turn + 1}`).toBe(2);
    }
    const all = await codes(supervisor);
    expect(all.filter((code) => code === "running")).toHaveLength(2);
    expect(all.filter((code) => code === "subagent_concurrency_limit")).toHaveLength(7);
    const messages = new Set((await supervisor.list()).flatMap(({ message }) => message ?? []));
    const refusal = (where: string) =>
      `Subagent not started: 2 subagents are already running ${where}, the limit is 2. Wait for one to finish, or set maxConcurrent higher.`;
    expect([...messages]).toEqual([refusal("for this run"), refusal("in this chat")]);
    const [first] = await supervisor.list();
    await supervisor.cancel(first!.id);
    await supervisor.wait(first!.id);
    await run({ sessionId: "a-chat" });
    expect((await codes(supervisor)).filter((code) => code === "running")).toHaveLength(2);
  }, 60_000);

  it("does not count those of runs that go on at the same time, though an app gives them one session id", async () => {
    const { run, supervisor } = desk(answer, { starts: 3, supervisor: { maxConcurrent: 4 } });
    await Promise.all([1, 2, 3].map(() => run({ sessionId: "the-app" })));
    expect(await codes(supervisor)).toEqual(Array.from({ length: 9 }, () => "running"));
    // They count for the next turn, when their own turns are over.
    await run({ sessionId: "the-app" });
    expect((await codes(supervisor)).slice(9)).toEqual(
      Array.from({ length: 3 }, () => "subagent_concurrency_limit"),
    );
  }, 60_000);

  it("does not count earlier turns' in a sandbox that the project holds, which no turn ends", async () => {
    const held = new LocalSandbox({ mode: "local", root });
    const { run, supervisor } = desk(answer, {
      starts: 3,
      supervisor: { maxConcurrent: 4 },
      app: { sandboxFactory: () => held },
    });
    for (let turn = 0; turn < 2; turn += 1) await run({ sessionId: "a-chat" });
    expect(await codes(supervisor)).toEqual(Array.from({ length: 6 }, () => "running"));
  }, 60_000);

  it("does not count another chat's, nor another person's with the same chat id", async () => {
    const { run, supervisor } = desk(answer, { supervisor: { maxConcurrent: 1 } });
    await run({ sessionId: "a-chat", userId: "ana" });
    await run({ sessionId: "b-chat", userId: "ana" });
    await run({ sessionId: "a-chat", userId: "bo" });
    await run();
    await run();
    expect(await codes(supervisor)).toEqual(Array(5).fill("running"));
    await run({ sessionId: "a-chat", userId: "ana" });
    expect((await codes(supervisor)).at(-1)).toBe("subagent_concurrency_limit");
  }, 60_000);

  /** An app whose tools and supervisor are made anew for each turn, as a factory makes them. */
  const perTurn = () => {
    const made: SubagentSupervisor[] = [];
    const turn = async (
      input: Omit<RunInput, "input">,
      call: { readonly name: string; readonly arguments: JsonObject } = {
        name: "subagent_session_start",
        arguments: { task: "Work.", profileId: "helper" },
      },
    ) => {
      const one = desk(answer, { supervisor: { maxConcurrent: 2 }, call });
      made.push(one.supervisor);
      const output = await one.run(input);
      return output.toolResults[0]!;
    };
    return { made, turn };
  };

  it("counts them, and finds and cancels them, when each turn makes its own supervisor", async () => {
    const { turn, made } = perTurn();
    const ana = { sessionId: "a-chat", userId: "ana" },
      bo = { sessionId: "a-chat", userId: "bo" };
    const started: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const { content } = await turn(ana);
      const session = content as { id: string; status: string; error?: string };
      if (session.status === "running") started.push(session.id);
      else expect(session.error).toBe("subagent_concurrency_limit");
    }
    expect(started).toHaveLength(2);
    if (posix) expect(programs(), "over three turns").toBe(2);
    const [id] = started as [string, string];
    const status = { name: "subagent_session_status", arguments: { sessionId: id } };
    expect((await turn(ana, status)).content).toMatchObject({ id, status: "running" });
    expect((await turn(bo, status)).ok, "another person's chat").toBe(false);
    const cancel = { name: "subagent_session_cancel", arguments: { sessionId: id } };
    expect((await turn(bo, cancel)).ok).toBe(false);
    if (posix) expect(programs()).toBe(2);
    expect((await turn(ana, cancel)).content).toMatchObject({ id });
    await made[0]!.wait(id);
    if (posix) expect(programs()).toBe(1);
    expect((await turn(ana, status)).content, "its end stays readable").toMatchObject({
      id,
      status: "cancelled",
    });
    expect(((await turn(ana)).content as { status: string }).status, "there is room again").toBe(
      "running",
    );
  }, 90_000);
});
