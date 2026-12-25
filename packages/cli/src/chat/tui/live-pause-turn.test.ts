import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLiveTuiController } from "./live-controller.js";
import {
  HIGH_PRESSURE_PROMPT_TOKENS,
  buildFoldableHistory,
  lastBusyFrame,
  runSettleCleanups,
  startPressureController,
  systemText,
} from "./settle-fixture.test-helper.js";
import { setOwnSlashCommands } from "./slash-newer-commands.js";
import { routeChatSubmit, type TuiSubmitHandlers } from "./slash.js";
import type { TuiApprovalRequest, TuiEventHandlers, TuiStatus } from "./types.js";

/** The time limit of one model call: five minutes in the chat, less where a test sets it. */
const modelCallLimit: { ms?: number } = {};
vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return {
    ...core,
    withModelProviderOperationDeadline: (provider: ModelProvider, ms: number) =>
      core.withModelProviderOperationDeadline(provider, modelCallLimit.ms ?? ms),
  };
});

type Step = (request: ModelRequest) => ModelResponse | Promise<ModelResponse>;

const TEAM_TASK =
  "compare three independent caching strategies, then draft a plan, then list the risks";
const say =
  (content: string): Step =>
  () => ({ content });
const callTool =
  (name: string, args: Record<string, string>): Step =>
  () => ({
    content: "",
    toolCalls: [{ id: `call-${name}`, name, arguments: args }],
  });

/** A model answer that comes only when the test says so. */
function answerLater(answer: Step) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { step: (async (request) => (await gate, answer(request))) satisfies Step, release };
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  delete modelCallLimit.ms;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** `asks` leaves the approvals on, so that a risky call opens a card. `ownPause`: the person has a workflow named pause. */
async function chat(
  steps: readonly Step[],
  args: readonly string[] = [],
  asks = false,
  ownPause = false,
) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-pause-turn-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const requests: ModelRequest[] = [];
  const rest = [...steps];
  const generate = async (request: ModelRequest): Promise<ModelResponse> => {
    requests.push(request);
    return (rest.shift() ?? say("done"))(request);
  };
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    generate,
    async *stream(request) {
      yield { kind: "model.stream.completed", response: await generate(request) };
    },
  };
  const messages: string[] = [];
  const memory = new InMemoryMemoryStore();
  const tools: string[] = [];
  const approvals: TuiApprovalRequest[] = [];
  let settled = 0;
  let status: Partial<TuiStatus> = {};
  const handlers: TuiEventHandlers = {
    onMessage: (message) => messages.push(message.text),
    onStatus: (patch) => {
      status = { ...status, ...patch };
      if (patch.settledTurn === true) settled += 1;
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onThinking: () => {},
    onTool: (tool) => tools.push(`${tool.name} ${tool.state}`),
    onApproval: (request) => approvals.push(request),
    onModelOptions: () => {},
    onExit: () => {},
  };
  const workspaceRoot = path.join(root, "work");
  await mkdir(workspaceRoot);
  if (ownPause) {
    const workflows = path.join(root, "home", "workflows");
    await mkdir(workflows, { recursive: true });
    await writeFile(
      path.join(workflows, "pause.workflow.json"),
      JSON.stringify({
        id: "my-pause",
        name: "My pause",
        entryNodeIds: ["input"],
        outputNodeId: "final",
        nodes: [
          { id: "input", kind: "input" },
          { id: "final", kind: "output", config: { inputFrom: "input" } },
        ],
        edges: [{ id: "e", source: "input", target: "final" }],
      }),
    );
    cleanups.push(async () => setOwnSlashCommands());
  }
  const controller = createLiveTuiController({
    io: {
      provider,
      memory,
      workspace: workspaceRoot,
      env: {
        ...process.env,
        OMEGA_HOME: path.join(root, "home"),
        OMEGA_BRAIN_DIR: path.join(root, "brain"),
      },
    },
    args: [
      "--model",
      "fixture",
      "--lean",
      ...(args.includes("--max-retries") ? [] : ["--max-retries", "0"]),
      "--no-society-roster-seed",
      ...(asks ? [] : ["--dangerously-allow-all-tools"]),
      ...args,
    ],
    workspaceRoot,
  });
  cleanups.push(async () => controller.shutdown?.());
  await controller.start(handlers);
  return {
    controller,
    workspaceRoot,
    requests,
    memory,
    messages,
    tools,
    approvals,
    settled: () => settled,
    status: () => status,
    until: (check: () => unknown) =>
      vi.waitFor(() => expect(check()).toBeTruthy(), { timeout: 10_000 }),
    said: (text: string) => messages.some((message) => message.includes(text)),
    async type(command: string, answer: string) {
      const before = messages.length;
      controller.dispatchSlash!(command);
      await vi.waitFor(() => expect(messages.slice(before).join("\n")).toContain(answer), {
        timeout: 10_000,
      });
    },
    /** Long enough for a start that is not held to show. */
    nothingStarts: async () => {
      const before = [requests.length, tools.filter((tool) => tool.endsWith("running")).length];
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect([requests.length, tools.filter((tool) => tool.endsWith("running")).length]).toEqual(
        before,
      );
    },
  };
}

describe("/pause and /resume in the live chat", () => {
  it("holds the tool the running model call asks for, then the turn goes on to its end", async () => {
    const first = answerLater(callTool("file_list", { path: "." }));
    const t = await chat([first.step, say("all done")]);
    t.controller.submit("list the files");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    expect(t.status().paused).toBe(true);
    first.release();
    await t.until(() => t.tools.length > 0);
    await t.nothingStarts();
    expect(t.tools.some((tool) => tool.endsWith("running"))).toBe(false);
    await t.type("/resume", "Turn resumed.");
    await t.until(() => t.status().busy === false);
    expect(t.tools).toContain("file_list ok");
    expect(t.requests).toHaveLength(2);
    expect(t.status().paused).toBe(false);
  }, 30_000);

  it("runs a person's own pause under its name, and holds the turn on /omega:pause", async () => {
    const first = answerLater(say("all done"));
    const t = await chat([first.step], [], false, true);
    // As the message box sends it: the line first says what it means there.
    const backendSlash = (line: string) => void t.controller.dispatchSlash!(line);
    const enter = async (line: string, answer: string) => {
      const before = t.messages.length;
      routeChatSubmit(line, { backendSlash } as Partial<TuiSubmitHandlers> as TuiSubmitHandlers);
      await t.until(() => t.messages.slice(before).join("\n").includes(answer));
    };
    await enter("/pause", "Started background workflow");
    await enter("/omega:pause", "No turn is running");
    t.controller.submit("answer me");
    await t.until(() => t.requests.length === 1);
    await enter("/pause", "Started background workflow");
    expect(t.status().paused).not.toBe(true);
    await enter("/omega:pause", "Turn paused.");
    expect(t.status().paused).toBe(true);
    await t.type("/resume", "Turn resumed."); // the App takes this line itself while a turn is paused
    first.release();
    await t.until(() => t.status().busy === false);
  }, 30_000);

  it("holds the next model call after a tool that ran already", async () => {
    const t = await chat([callTool("terminal_exec", { command: "sleep 1" }), say("all done")]);
    t.controller.submit("run it");
    await t.until(() => t.tools.some((tool) => tool.endsWith("running")));
    await t.type("/pause", "Turn paused.");
    await t.until(() => t.tools.some((tool) => tool.endsWith("ok")));
    await t.nothingStarts();
    expect(t.requests).toHaveLength(1);
    await t.type("/resume", "Turn resumed.");
    await t.until(() => t.requests.length === 2);
  }, 30_000);

  it.each([
    ["saves its answer", false],
    ["saves nothing after /delete --all, which does not wait for it", true],
  ])(
    "a turn that goes on after a pause %s",
    async (_name, deleted) => {
      const first = answerLater(callTool("file_list", { path: "." }));
      const t = await chat([first.step, say("The boat Marigold lies in Lisbon harbour.")]);
      const saved = async () =>
        (await t.memory.list()).some(({ content }) => content.includes("Marigold"));
      t.controller.submit("Where does the boat lie?");
      await t.until(() => t.requests.length === 1);
      await t.type("/pause", "Turn paused.");
      first.release();
      await t.nothingStarts();
      if (deleted) await t.type("/delete --all confirm", "Deleted project history");
      await t.type("/resume", "Turn resumed.");
      await t.until(() => t.status().busy === false);
      expect(t.requests).toHaveLength(2);
      if (deleted) await t.until(() => t.said("Not saved in memory: what a task found"));
      else await vi.waitFor(async () => expect(await saved()).toBe(true), { timeout: 10_000 });
      expect(await saved()).toBe(!deleted);
    },
    30_000,
  );

  it("does not count the pause against the time limit of a model call", async () => {
    modelCallLimit.ms = 300;
    const t = await chat([callTool("terminal_exec", { command: "sleep 1" }), say("all done")]);
    t.controller.submit("run it");
    await t.until(() => t.tools.some((tool) => tool.endsWith("running")));
    await t.type("/pause", "Turn paused.");
    await t.until(() => t.tools.some((tool) => tool.endsWith("ok")));
    await new Promise((resolve) => setTimeout(resolve, 900));
    await t.type("/resume", "Turn resumed.");
    await t.until(() => t.status().busy === false);
    expect(t.requests).toHaveLength(2);
    expect(t.said("all done")).toBe(true);
  }, 30_000);

  it.each([
    ["longer than the time limit of a call", 2_500],
    ["for most of the time limit of a call", 1_000],
  ])(
    "goes on after a pause between two tries of a failing provider, %s",
    async (_name, pauseMs) => {
      modelCallLimit.ms = 1_500;
      const t = await chat(
        [
          () => {
            throw Object.assign(new Error("503 service unavailable"), { status: 503 });
          },
          async (request) => {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
            return say("all done")(request);
          },
        ],
        ["--max-retries", "3"],
      );
      t.controller.submit("hello");
      await t.until(() => t.requests.length === 1);
      await t.type("/pause", "Turn paused.");
      await new Promise((resolve) => setTimeout(resolve, pauseMs));
      expect(t.requests).toHaveLength(1);
      expect(t.status()).toMatchObject({ busy: true, paused: true });
      await t.type("/resume", "Turn resumed.");
      await t.until(() => t.status().busy === false);
      expect(t.requests).toHaveLength(2);
      expect(t.said("all done")).toBe(true);
    },
    30_000,
  );

  it.each([
    ["a team turn", [], ""],
    ["auto mode", ["--society-auto"], ""],
    ["a team turn with an attachment", [], " @notes.md"],
  ])(
    "holds %s that is still being prepared, before it sends anything",
    async (_name, args, attachment) => {
      const t = await chat([], args);
      await writeFile(path.join(t.workspaceRoot, "notes.md"), "# Notes\n");
      if (args.length === 0) t.controller.setSocietyMode!(true);
      t.controller.submit(`${TEAM_TASK}${attachment}`);
      await t.type("/pause", "Turn paused.");
      await t.nothingStarts();
      expect(t.requests).toHaveLength(0);
      expect(t.status().statusLabel).not.toContain("Team starting");
      await t.type("/resume", "Turn resumed.");
      await t.until(() => t.requests.length > 0);
    },
    30_000,
  );

  it.each(["delegate_to_society", "run_task_tree", "start_background_task"])(
    "holds %s, so that no agent starts while the turn is paused",
    async (name) => {
      const first = answerLater(callTool(name, { task: TEAM_TASK }));
      const t = await chat([first.step]);
      t.controller.submit("hello");
      await t.until(() => t.requests.length === 1);
      await t.type("/pause", "Turn paused.");
      first.release();
      await t.nothingStarts();
      expect(t.requests).toHaveLength(1);
      expect(t.status().bgTasks ?? 0).toBe(0);
      await t.type("/resume", "Turn resumed.");
      await t.until(() => t.requests.length > 1);
    },
    30_000,
  );

  it("refuses while a delegated team works, and says how to go on", async () => {
    const member = answerLater(say("a contribution"));
    const t = await chat([callTool("delegate_to_society", { task: TEAM_TASK }), member.step]);
    t.controller.submit("hello");
    await t.until(() => t.requests.length >= 2);
    await t.type("/pause", "Not paused: a team of agents works on this turn");
    expect(t.status().paused).not.toBe(true);
    member.release();
  }, 30_000);

  it.each(["setSocietyMode", "setSocietyElastic"] as const)(
    "refuses while a team turn runs (%s)",
    async (mode) => {
      const member = answerLater(say("a contribution"));
      const t = await chat([member.step, member.step, member.step]);
      t.controller[mode]!(true);
      t.controller.submit(TEAM_TASK);
      await t.until(() => t.requests.length > 0);
      await t.type("/pause", "Not paused: a team of agents works on this turn");
      member.release();
    },
    30_000,
  );

  it("lets a background agent go on and counts it", async () => {
    const lane = answerLater(say("the lane's report"));
    const next = answerLater(say("all done"));
    const isLane = (request: ModelRequest): boolean =>
      JSON.stringify(request.messages).includes("Run this as a background");
    const later: Step = (request) => (isLane(request) ? lane.step(request) : next.step(request));
    const t = await chat([
      callTool("start_background_task", { task: "read both files" }),
      later,
      later,
    ]);
    t.controller.submit("hello");
    await t.until(() => t.requests.some(isLane) && t.requests.length >= 3);
    await t.type("/pause", "1 background agent goes on and is still charged");
    expect(t.status()).toMatchObject({ paused: true, bgTasks: 1 });
    lane.release();
    await t.until(() => t.status().bgTasks === 0);
    expect(t.status().paused).toBe(true);
    next.release();
  }, 30_000);

  it("starts nothing that it held once the turn is stopped", async () => {
    const first = answerLater(callTool("file_list", { path: "." }));
    const t = await chat([first.step]);
    t.controller.submit("list the files");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    first.release();
    await t.until(() => t.tools.length > 0);
    t.controller.interrupt();
    await t.nothingStarts();
    expect(t.requests).toHaveLength(1);
    expect(t.tools.some((tool) => tool.endsWith("running"))).toBe(false);
    expect(t.status()).toMatchObject({ busy: false, paused: false });
  }, 30_000);

  it("says that nothing is left to resume when the last step ends the turn", async () => {
    const last = answerLater(say("all done"));
    const t = await chat([last.step]);
    t.controller.submit("hello");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    last.release();
    await t.until(() => t.said("The turn ended while it was paused"));
    expect(t.status()).toMatchObject({ busy: false, paused: false });
    await t.type("/pause", "No turn is running");
    t.controller.submit("and then?");
    await t.until(() => t.requests.length === 2);
  }, 30_000);
});

describe("a pause that outlives its turn", () => {
  /** A goal loop whose first step ended while the turn was paused. */
  async function pausedGoalLoop(first = "still at it", second: Step = say("[[goal-met]]")) {
    const last = answerLater(say(first));
    const t = await chat([last.step, second]);
    t.controller.dispatchSlash!("/goal run tidy the notes --max-iterations 5");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    return { ...t, endTurn: last.release };
  }

  it("keeps the goal loop from its next step until /resume", async () => {
    const t = await pausedGoalLoop();
    t.endTurn();
    await t.until(() => t.said("After /resume: the next step of the goal loop."));
    expect(t.said("iteration 1")).toBe(true);
    await t.nothingStarts();
    expect(t.requests).toHaveLength(1);
    expect(t.settled()).toBe(0);
    expect(t.status()).toMatchObject({ busy: true, paused: true });
    await t.type("/pause", "The turn is already paused.");
    await t.type("/resume", "Resumed: the next step of the goal loop.");
    await t.until(() => t.requests.length === 2 && t.status().busy === false);
    expect(t.status().paused).toBe(false);
  }, 30_000);

  it("ends with the loop when that turn was its last step", async () => {
    const t = await pausedGoalLoop("all tidy\n[[goal-met]]");
    t.endTurn();
    await t.until(() => t.said("nothing to resume"));
    expect(t.status()).toMatchObject({ busy: false, paused: false });
    expect(t.settled()).toBe(1);
    expect(t.requests).toHaveLength(1);
  }, 30_000);

  it.each([
    [
      "/goal stop",
      (t: Awaited<ReturnType<typeof chat>>) => t.type("/goal stop", "nothing to resume"),
    ],
    ["Esc", async (t: Awaited<ReturnType<typeof chat>>) => t.controller.interrupt()],
  ])(
    "%s ends it, and the loop starts nothing",
    async (_name, stop) => {
      const t = await pausedGoalLoop();
      t.endTurn();
      await t.until(() => t.said("the pause goes on"));
      await stop(t);
      await t.nothingStarts();
      expect(t.requests).toHaveLength(1);
      expect(t.status()).toMatchObject({ busy: false, paused: false });
      t.controller.submit("hello");
      await t.until(() => t.requests.length === 2);
    },
    30_000,
  );

  it("holds queued messages, also one that comes after the turn, and sends them after /resume", async () => {
    const last = answerLater(say("done"));
    const t = await chat([last.step]);
    t.controller.submit("hello");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    t.controller.submitExternal!("my follow-up");
    last.release();
    await t.until(() => t.said("After /resume: 1 queued message."));
    t.controller.submit("one more");
    await t.until(() => t.said("Paused, so your message waits in the queue."));
    await t.nothingStarts();
    expect(t.requests).toHaveLength(1);
    // The frame that lets the app send the first queued message comes with /resume, not before.
    expect(t.settled()).toBe(0);
    await t.type("/resume", "Resumed: 2 queued messages.");
    await t.until(() => t.settled() === 1);
    expect(t.status()).toMatchObject({ busy: false, paused: false });
  }, 30_000);
});

describe("the automatic summary of a long conversation, after a turn that ended paused", () => {
  afterEach(runSettleCleanups);

  it("is not asked for before /resume", async () => {
    const { controller, provider, c } = await startPressureController(true);
    await buildFoldableHistory(controller, c);
    provider.promptTokens = HIGH_PRESSURE_PROMPT_TOKENS;
    const release = provider.holdNextTurn();
    const before = provider.requests.length;
    controller.submit("hi four");
    await vi.waitFor(() => expect(provider.requests.length).toBe(before + 1), { timeout: 20_000 });
    controller.dispatchSlash!("/pause");
    await vi.waitFor(() => expect(systemText(c.messages)).toContain("Turn paused."));
    release();
    await vi.waitFor(
      () =>
        expect(systemText(c.messages)).toContain("After /resume: the summary that frees context."),
      { timeout: 20_000 },
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(provider.compactRequests).toBe(0);
    expect(c.messages.some((message) => message.id.startsWith("autocompact-"))).toBe(false);
    controller.dispatchSlash!("/resume");
    await vi.waitFor(() => expect(provider.compactRequests).toBe(1), { timeout: 20_000 });
    await vi.waitFor(() => expect(lastBusyFrame(c.status)?.busy).toBe(false), {
      timeout: 20_000,
    });
  }, 120_000);
});

/** Asked about on every host, and seen when it ran; `rm` is refused where nothing confines the shell, as on Windows. */
const ASKED = "chmod -R 777 scratch; mkdir made";

describe("approval cards while a turn is paused", () => {
  it("what the turn asks for starts after /resume, and its card carries that", async () => {
    const first = answerLater(callTool("terminal_exec", { command: ASKED }));
    const t = await chat([first.step], [], true);
    await mkdir(path.join(t.workspaceRoot, "scratch"));
    t.controller.submit("clean up");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    first.release();
    await t.until(() => t.approvals.length === 1);
    expect(t.approvals[0]!.ofRunningTurn).toBe(true);
    await t.controller.resolveApproval(t.approvals[0]!.id, "once");
    await t.nothingStarts();
    expect(existsSync(path.join(t.workspaceRoot, "made"))).toBe(false);
    await t.type("/resume", "Turn resumed.");
    await t.until(() => existsSync(path.join(t.workspaceRoot, "made")));
  }, 30_000);

  it("a tool that asks while it runs waits for /resume too", async () => {
    const t = await chat(
      [callTool("schedule_task", { when: "when chmod -R 777 scratch then", prompt: "look" })],
      [],
      true,
    );
    await mkdir(path.join(t.workspaceRoot, "scratch"));
    t.controller.submit("watch it");
    await t.until(() => t.approvals.length === 1);
    await t.controller.resolveApproval(t.approvals[0]!.id, "once");
    // The tool runs now, and asks about its command.
    await t.until(() => t.approvals.length === 2);
    await t.type("/pause", "Turn paused.");
    await t.controller.resolveApproval(t.approvals[1]!.id, "once");
    await t.nothingStarts();
    expect(t.tools.some((tool) => tool.endsWith("ok"))).toBe(false);
    await t.type("/resume", "Turn resumed.");
    await t.until(() => t.tools.some((tool) => tool.endsWith("ok")));
  }, 30_000);

  it("a command the person types is not held, and its card does not say so", async () => {
    const last = answerLater(say("all done"));
    const t = await chat([last.step], [], true);
    await mkdir(path.join(t.workspaceRoot, "scratch"));
    t.controller.submit("hello");
    await t.until(() => t.requests.length === 1);
    await t.type("/pause", "Turn paused.");
    t.controller.dispatchSlash!(`/run ${ASKED}`);
    await t.until(() => t.approvals.length === 1);
    expect(t.approvals[0]!.ofRunningTurn).toBeUndefined();
    await t.controller.resolveApproval(t.approvals[0]!.id, "once");
    await t.until(() => existsSync(path.join(t.workspaceRoot, "made")));
    expect(t.status().paused).toBe(true);
    last.release();
  }, 30_000);
});
