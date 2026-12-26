/**
 * The team board on the real controller, on every route that runs several helpers: the fixed society, the elastic one,
 * `delegate_to_society`, and a task tree's society and elastic nodes. The board must hold every helper the forwarded
 * trees hold, each with its task and its end.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { createLiveTuiController } from "./live-controller.js";
import { tuiSocietyControlOf } from "./society-control.js";
import { TeamBoards } from "./team-boards.js";
import { drawTeam, FIRST_VIEW, openHelpers } from "./team-draw.js";
import { teamLogPlaceOf } from "./use-team-board.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const TASK = "wire omega chat organism through memory, tools, society, and task distribution";
const TREE = JSON.stringify({
  mode: "tree",
  rationale: "Research first, then integrate.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect the seams",
      objective: "Inspect memory, society, tool, and task distribution seams.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Seams are identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "integrate",
      title: "Integrate the organism",
      objective: "Integrate evidence with elastic society and task distribution.",
      role: "integrator",
      dependsOn: ["inspect"],
      successCriteria: ["Integration uses durable receipts."],
      expectedEvidence: ["task-tree receipt"],
    },
  ],
});

/** Answers every planner, member and joiner; the chat agent calls `mainCall` once, then answers. */
class RouteProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly mainCall?: Omit<ToolCall, "id">) {}
  private called = false;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (JSON.stringify(request.messages).includes("VERDICT:"))
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    const agent = request.agent.id;
    if (agent === "chat-metacognition-monitor")
      return { content: JSON.stringify({ confidence: 0.8, rationale: "on track" }) };
    if (agent === "omega-chat-task-planner") return { content: TREE };
    if (agent === "society-emergence-orchestrator")
      return { content: '{"fitScore": 80, "rationale": "fits"}' };
    if (agent === "elastic-decomposer")
      return { content: JSON.stringify(["Inspect the first part.", "Inspect the second part."]) };
    if (
      this.mainCall !== undefined &&
      !this.called &&
      request.tools?.some((tool) => tool.name === this.mainCall!.name) === true &&
      !agent.startsWith("chat-s")
    ) {
      this.called = true;
      return { content: "", toolCalls: [{ id: "main-call-1", ...this.mainCall }] };
    }
    return { content: "A short, finished contribution with its evidence." };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}


describe("the team board holds every helper, on every route", () => {
  let ws: string | undefined;
  let controller: ChatTuiController | undefined;
  afterEach(async () => {
    vi.unstubAllEnvs();
    await (controller?.shutdown?.() ?? Promise.resolve(controller?.stop()));
    controller = undefined;
    if (ws !== undefined)
      await rm(ws, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
    ws = undefined;
  });

  /** One turn on the real controller: the board its events make, the members its trees held, and the controls' answer. */
  async function turn(
    provider: ModelProvider,
    mode: string,
    prompt: string,
    more?: (live: ChatTuiController, boards: TeamBoards) => Partial<TuiEventHandlers>,
    /** What the test waits for; without it the end of the turn. */
    until?: (boards: TeamBoards) => boolean,
  ) {
    ws = await mkdtemp(path.join(tmpdir(), "omega-society-board-"));
    execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
    vi.stubEnv("OMEGA_HOME", path.join(ws, ".omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(ws, ".omega-home", "brain"));
    recordDirectoryTrustDecision({
      workspaceRoot: ws,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: process.env,
    });
    const live = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: ws },
      args: [
        "--model",
        "fixture",
        "--max-retries",
        "0",
        "--no-society-auto",
        "--no-society-roster-seed",
      ],
      workspaceRoot: ws,
    });
    controller = live;
    const boards = new TeamBoards(() => ({ text: prompt, at: Date.now() }), teamLogPlaceOf(live));
    let busy = false;
    const inTrees = new Set<string>();
    const status: Partial<TuiStatus>[] = [];
    const controls = new Set<boolean | undefined>();
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onModelOptions: () => {},
      onExit: () => {},
      onStatus: (next) => {
        status.push(next);
        if (typeof next.busy !== "boolean" || next.busy === busy) return;
        busy = next.busy;
        // As the chat does it: the message is over with its last status.
        if (busy) boards.messageBegan();
        else if (until !== undefined) boards.messageEnded("stopped by you", undefined);
      },
      onApproval: (request) => {
        void live.resolveApproval(request.id, "once");
      },
      onSocietyTree: (tree) => {
        for (const node of tree?.nodes.values() ?? []) for (const agent of node.agents) inTrees.add(agent.id);
      },
      onTeamWatch: (event) => boards.watch(event),
      onSocietyBoardEvent: (event) => {
        boards.event(event);
        controls.add(tuiSocietyControlOf(live)?.available?.());
      },
      ...more?.(live, boards),
    };
    await live.start(handlers);
    live.setWorkflowMode?.(mode as never);
    live.submit(prompt);
    await vi.waitFor(
      () =>
        expect(
          until?.(boards) ??
            status.some((frame) => frame.busy === false && frame.settledTurn === true),
        ).toBe(true),
      { timeout: 45_000 },
    );
    return { boards, board: boards.running!, inTrees, controls: [...controls] };
  }

  const COMPARE = "compare three caching strategies, then draft a plan, then list the risks";
  const FIVE_PARTS = ["write-through", "write-back", "read-through", "cache-aside", "refresh-ahead"].map((name, index) => ({
    id: `part-${index + 1}`,
    goal: `Describe the ${name} strategy of a cache`,
    role: "explore",
    independent: true,
    scope: [`${name} caching`],
    dependsOn: [],
    successCriterion: 'the answer contains exactly "finished contribution"',
  }));
  it.each([
    {
      route: "the fixed society",
      mode: "society",
      prompt: COMPARE,
      call: undefined,
      controlled: true,
    },
    {
      route: "the elastic society",
      mode: "elastic",
      prompt: COMPARE,
      call: undefined,
      controlled: false,
    },
    {
      route: "delegate_to_society",
      mode: "direct",
      prompt: `Call delegate_to_society for this: ${COMPARE}`,
      call: { name: "delegate_to_society", arguments: { task: COMPARE } },
      controlled: false,
    },
    {
      // Parts of one role go to one member, and the first begins with the first thing the board hears of the run.
      route: "delegate_to_society with five parts of one role",
      mode: "direct",
      prompt: `Call delegate_to_society for this: ${COMPARE}`,
      call: { name: "delegate_to_society", arguments: { task: COMPARE, children: FIVE_PARTS } },
      controlled: false,
    },
    {
      route: "a task tree's society nodes",
      mode: "society",
      prompt: TASK,
      call: { name: "run_task_tree", arguments: { task: TASK, maxLaunches: 1 } },
      controlled: false,
    },
    {
      route: "a task tree's elastic nodes",
      mode: "elastic",
      prompt: TASK,
      call: { name: "run_task_tree", arguments: { task: TASK, maxLaunches: 1 } },
      controlled: false,
    },
  ])(
    "$route",
    async ({ mode, prompt, call, controlled }) => {
      const { board, inTrees, controls } = await turn(new RouteProvider(call), mode, prompt);
      expect(inTrees.size).toBeGreaterThan(0);
      const helpers = [...board.helpers.values()];
      // The other parts of a task tree are background tasks: no team has them, so they are in no tree.
      const inTeams = helpers.filter((helper) => helper.lane === undefined);
      expect(new Set(inTeams.map((helper) => helper.memberId))).toEqual(inTrees);
      if (call?.name !== "run_task_tree") expect(inTeams).toHaveLength(helpers.length);
      // The last task of the plan waits for one that Omega does itself, and does not begin in this message.
      const left = call?.name === "run_task_tree" ? 1 : 0;
      expect(board.toBegin).toBe(left);
      for (const helper of helpers) {
        expect(helper.task).not.toBe("");
        expect(helper.end).toBe("done");
      }
      expect(board.formingAt).toBeLessThanOrEqual(helpers[0]!.handedAt);
      const shown = [...board.current()].length;
      const screen = drawTeam({ board, view: { ...FIRST_VIEW, chosen: "omega" }, columns: 110, rows: 34, now: Date.now(), controls: false });
      expect(screen.rows.map((row) => row.map((piece) => piece.text).join("")).join("\n")).toContain(left === 0 ? `${shown} done` : `${shown} of ${shown + left} done`);
      // Only the fixed society takes the board's controls; on the other routes they say so.
      expect(controls).toEqual([controlled]);
    },
    60_000,
  );

  /** What is asked of a provider is answered once `open` is called, or never when its run is ended. */
  function gate(): { readonly open: () => void; readonly wait: (request: ModelRequest) => Promise<void> } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const wait = ({ signal }: ModelRequest): Promise<void> =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        void opened.then(resolve);
      });
    return { open, wait };
  }

  it("an elastic team that is stopped has ended for good: what comes late begins no other", async () => {
    const { wait } = gate();
    class SlowMembers extends RouteProvider {
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        if (JSON.stringify(request.messages).includes("Inspect the second part.") && request.agent.id !== "elastic-decomposer")
          await wait(request);
        return super.generate(request);
      }
    }
    let late = 0;
    const planned: string[] = [];
    const { boards } = await turn(
      new SlowMembers({ name: "run_task_tree", arguments: { task: TASK, maxLaunches: 1 } }),
      "elastic",
      TASK,
      (live, made) => ({
        onSocietyBoardEvent: (event) => {
          made.event(event);
          // One of the two has its result, the other one is at work: the person stops it.
          if (event.kind === "agent.task.completed" && made.message !== undefined)
            setTimeout(() => live.interrupt(), 20);
        },
        onSocietyTree: (tree) => {
          if (made.message === undefined) late += 1;
          made.tree(tree);
        },
        onTeamWatch: (event) => {
          if (event.kind === "tasks") planned.push(`${event.runId.split("-")[0]} ${event.tasks}`);
          made.watch(event);
        },
      }),
      (made) => made.ended !== undefined && late > 0,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The plan has seven tasks that somebody gets, and the team that does one of them cut it into two.
    expect(planned).toEqual(["background 7", "elastic 2"]);
    expect(boards.running).toBeUndefined();
    expect(boards.boards).toHaveLength(1);
    const team = [...boards.ended!.helpers.values()].filter(({ lane }) => lane === undefined);
    expect(team.map(({ end }) => end).sort()).toEqual(["done", "stopped"]);
    expect(team.find(({ end }) => end === "stopped")?.reason).toBe("you stopped it");
  }, 60_000);

  it("what works in the background is shown working when the message has ended, with all it reads at once", async () => {
    const message = gate();
    const things = gate();
    class InTheBackground extends RouteProvider {
      private read = false;
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        const said = JSON.stringify(request.messages);
        if (said.includes("Item: ")) {
          await things.wait(request);
          return { content: "It is good for writing.", usage: { inputTokens: 40, outputTokens: 2 } };
        }
        if (said.includes("Run this as a background")) {
          await message.wait(request);
          if (this.read) return { content: "All three are good." };
          this.read = true;
          return {
            content: "",
            usage: { inputTokens: 700, outputTokens: 30 },
            toolCalls: [
              {
                id: "wide-1",
                name: "wide_research",
                arguments: { items: ["acme", "globex", "hooli"], instruction: "Say what is good about", concurrency: 2 },
              },
            ],
          };
        }
        return super.generate(request);
      }
    }
    const { boards } = await turn(
      new InTheBackground({
        name: "start_background_task",
        arguments: { agent: "researcher", task: "Compare the three laptops" },
      }),
      "direct",
      "Call start_background_task for this: compare the three laptops",
      (live) => ({
        onApproval: (request) => void live.resolveApproval(request.id, "once"),
      }),
      (made) => made.running !== undefined && made.message === undefined,
    );
    message.open();
    const board = boards.running!;
    await vi.waitFor(() => expect(openHelpers(board)).toBe(3), { timeout: 20_000 });
    const [lane, ...read] = [...board.current()];
    expect(lane).toMatchObject({ name: "Researcher", task: "Compare the three laptops" });
    expect(lane?.end).toBeUndefined();
    expect(read.map(({ name, end }) => [name.toLowerCase(), end])).toEqual([
      ["acme", undefined],
      ["globex", undefined],
    ]);
    expect(board.toBegin).toBe(1);
    things.open();
    await vi.waitFor(() => expect(board.endedAt).toBeDefined(), { timeout: 20_000 });
    expect(board.counts()).toMatchObject({ all: 4, done: 4 });
    expect(lane?.sentence).toBe("All three are good.");
    expect(lane?.tokens).toMatchObject({ input: 700, output: 30 });
    expect(lane?.steps.map((step) => step.words.doing)).toEqual(["answering many things from what the model knows"]);
    expect(read.at(-1)?.tokens?.input).toBe(40);
  }, 90_000);

  it("a delegated team that ends takes its announcement back, so no later one gets its limits", async () => {
    const told: string[] = [];
    const { board } = await turn(
      new RouteProvider({ name: "delegate_to_society", arguments: { task: COMPARE } }),
      "direct",
      `Call delegate_to_society for this: ${COMPARE}`,
      (_, made) => ({
        onTeamWatch: (event) => {
          if (event.kind === "forming" || event.kind === "forming-over") told.push(`${event.kind} ${event.way}`);
          made.watch(event);
        },
      }),
    );
    expect(board.helpers.size).toBeGreaterThan(0);
    expect(told).toHaveLength(2);
    expect(told[1]).toBe(told[0]!.replace("forming", "forming-over"));
  }, 60_000);

  it("nothing of a team stays when its chat is deleted, also not of a background task that is stopped for it", async () => {
    const { open, wait } = gate();
    class Slow extends RouteProvider {
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        if (JSON.stringify(request.messages).includes("Run this as a background")) await wait(request);
        return super.generate(request);
      }
    }
    let settled = 0;
    const { boards } = await turn(
      new Slow({ name: "start_background_task", arguments: { agent: "researcher", task: "Compare the three laptops" } }),
      "direct",
      "Call start_background_task for this: compare the three laptops",
      (live, made) => ({
        onApproval: (request) => void live.resolveApproval(request.id, "once"),
        onTeamWatch: (event) => {
          if (event.kind === "lane-end") settled += 1;
          made.watch(event);
        },
      }),
      (made) => made.running !== undefined && made.message === undefined,
    );
    const files = async (): Promise<string[]> =>
      (await readdir(ws!, { recursive: true })).filter((file) => /team-[^/]*\.jsonl$/u.test(file));
    await vi.waitFor(async () => expect(await files()).toHaveLength(1));
    expect(boards.toOpen?.helpers.size).toBe(1);
    // A report that is still to be written when the chat goes.
    boards.said([...boards.toOpen!.helpers.values()][0]!, "look at the price too");
    controller!.dispatchSlash?.("/delete confirm --json"); // without it the chat names the task first and asks
    await vi.waitFor(async () => expect(await files()).toEqual([]), { timeout: 20_000 });
    expect(boards.boards).toEqual([]);
    expect(boards.toOpen).toBeUndefined();
    open();
    await vi.waitFor(() => expect(settled).toBe(1), { timeout: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    boards.restore();
    expect([boards.boards, boards.toOpen, await files()]).toEqual([[], undefined, []]);
  }, 90_000);

  it("a helper's question to the person closes when the helper is ended, and the turn goes on", async () => {
    /** The first helper that works opens a page, which needs a yes. */
    class AskingProvider extends RouteProvider {
      private asked = false;
      override async generate(request: ModelRequest): Promise<ModelResponse> {
        if (
          !this.asked &&
          request.agent.id.includes("member") &&
          request.tools?.some((tool) => tool.name === "web_fetch") === true
        ) {
          this.asked = true;
          const call = { name: "web_fetch", arguments: { url: "https://example.com/rules" } };
          return { content: "", toolCalls: [{ id: "page-1", ...call }] };
        }
        return super.generate(request);
      }
    }
    const asked: string[] = [];
    const closed: string[] = [];
    const { board } = await turn(new AskingProvider(), "society", COMPARE, (live, boards) => ({
      onApproval: ({ id, askedBy }) => {
        asked.push(id);
        const helper = [...boards.running!.helpers.values()].find(
          (one) => one.memberId === askedBy?.memberId && one.partId === askedBy.partId,
        );
        // Nobody answers. The helper is ended, as its time limit would end it.
        setTimeout(() => tuiSocietyControlOf(live)?.stop(helper?.taskId ?? ""), 20);
      },
      onApprovalResolved: (id) => closed.push(id),
    }));
    expect(asked).toHaveLength(1);
    expect(closed).toEqual(asked);
    expect([...board.helpers.values()].some((helper) => helper.end === "stopped")).toBe(true);
  }, 60_000);
});
