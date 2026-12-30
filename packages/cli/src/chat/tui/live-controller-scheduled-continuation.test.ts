import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { scheduledContinuationsStorePath } from "../schedule-surface.js";
import { isListedScheduledTask, type ScheduledTask } from "../scheduler.js";
import { taskTreeBackgroundContinuationPrompt } from "../task-tree-continuation-hint.js";
import { createLiveTuiController } from "./live-controller.js";
import type {
  ChatTuiController,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiMessage,
  TuiStatus,
  TuiTool,
} from "./types.js";

/**
 * A person allows Omega's continuation prompt when they schedule it. When it fires nobody may be there, so it either
 * works on what they allowed, with no card, or it does not run and says so in the chat and in the schedule list.
 */

const RESPONSE: ModelResponse = { content: "VERDICT: CORRECT\nDone." };
const FIRST_TREE = "Use a task tree to compare a.txt and b.txt";
const OTHER_TREE = "Use a task tree to check a.txt and b.txt";
const CONTINUE = taskTreeBackgroundContinuationPrompt({
  route: "direct",
  waitMs: 100,
  maxSteps: 1,
});

/** Starts a task tree when it is asked to, and answers everything else. */
class AnswerProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === "omega-chat-task-planner") return { content: PLAN };
    const said = request.messages.filter(({ role }) => role !== "developer" && role !== "system");
    const last = said.at(-1);
    const text = last?.role === "user" ? JSON.stringify(last.content).slice(0, -1) : "";
    const asked = [FIRST_TREE, OTHER_TREE].find((words) => text.endsWith(words));
    if (asked === undefined) return RESPONSE;
    const call = { id: `tree-${asked.length}`, name: "run_task_tree", arguments: { task: asked } };
    return { content: "", toolCalls: [call] };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    if (response.content !== "")
      yield { kind: "model.stream.delta", content: String(response.content) };
    yield { kind: "model.stream.completed", response };
  }
}
const node = (id: string, dependsOn: readonly string[]) => ({
  ...{ id, title: id, objective: `${id} a.txt and b.txt`, role: "researcher", dependsOn },
  ...{ successCriteria: ["It is done."], expectedEvidence: ["file references"] },
});
const PLAN = JSON.stringify({
  ...{ mode: "tree", rationale: "Read, then compare." },
  nodes: [node("read", []), node("compare", ["read"])],
});

describe("live controller — a scheduled task-tree continuation", () => {
  let ws: string;
  let home: string;
  let sessionStore: InMemoryDurableRunStore;
  const open: ChatTuiController[] = [];
  beforeEach(async () => {
    sessionStore = new InMemoryDurableRunStore();
    ws = await mkdtemp(path.join(tmpdir(), "omega-scheduled-continuation-"));
    home = await mkdtemp(path.join(tmpdir(), "omega-scheduled-continuation-home-"));
    trust(ws);
  });
  afterEach(async () => {
    for (const live of open.splice(0)) await (live.shutdown?.() ?? Promise.resolve(live.stop()));
    for (const dir of [ws, home])
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  function trust(workspaceRoot: string): void {
    recordDirectoryTrustDecision({
      workspaceRoot,
      decision: "trusted",
      sessionId: "test",
      env: { ...process.env, OMEGA_HOME: home },
    });
  }

  async function chat(
    options: {
      readonly hold?: boolean;
      readonly workspaceRoot?: string;
      readonly answer?: "once" | "deny";
    } = {},
  ) {
    const workspaceRoot = options.workspaceRoot ?? ws;
    const cards: TuiApprovalRequest[] = [];
    const messages: TuiMessage[] = [];
    const tools: TuiTool[] = [];
    const held: string[] = [];
    let settled = 0;
    const live = createLiveTuiController({
      io: {
        provider: new AnswerProvider(),
        memory: new InMemoryMemoryStore(),
        sessionStore,
        workspace: workspaceRoot,
        env: { ...process.env, OMEGA_HOME: home },
      },
      args: ["--model", "fixture", "--max-retries", "0", "--session", "scheduled"],
      workspaceRoot,
    });
    open.push(live);
    const events: TuiEventHandlers = {
      onMessage: (message) => {
        messages.push(message);
      },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => {
        tools.push(tool);
      },
      onThinking: () => {},
      onStatus: (next: Partial<TuiStatus>) => {
        if (next.settledTurn === true) settled += 1;
      },
      onApproval: (request) => {
        cards.push(request);
        live.resolveApproval(request.id, options.answer ?? "once");
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {},
    };
    await live.start(events);
    // What the App does with a fired prompt: run it as a turn, or keep it until the running turn is over.
    live.onScheduledFire?.((prompt) => {
      if (options.hold === true) held.push(prompt);
      else live.submit(prompt);
    });
    const say = async (text: string): Promise<void> => {
      const before = settled;
      live.submit(text);
      await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
    };
    return {
      live,
      cards,
      held,
      say,
      settled: () => settled,
      fire: async (): Promise<void> => {
        const before = settled;
        expect(live.fireSchedulerEvent!("later")).toHaveLength(1);
        await vi.waitFor(() => expect(settled).toBeGreaterThan(before), { timeout: 20_000 });
      },
      schedule: () =>
        live.scheduleTask!({ prompt: CONTINUE, trigger: { kind: "event", event: "later" } }),
      // One per call: a call held on a card is queued again once the card is answered, and that is no new call.
      drives: () => {
        const held = new Set<string>();
        let calls = 0;
        for (const tool of tools) {
          if (tool.name !== "drive_task_tree") continue;
          if (tool.state === "awaiting-approval") held.add(tool.id);
          else if (tool.state === "queued" && !held.delete(tool.id)) calls += 1;
        }
        return calls;
      },
      trees: () =>
        tools.filter((tool) => tool.name === "run_task_tree" && tool.state === "ok").length,
      notRun: () =>
        messages
          .filter((message) => /scheduled task \S+ not run: /u.test(message.text))
          .map((message) => message.text),
    };
  }

  it("drives the tree it was scheduled for, with no card", async () => {
    const c = await chat();
    await c.say(FIRST_TREE);
    expect(c.trees()).toBe(1);
    await c.schedule();
    const before = c.settled();
    c.live.fireSchedulerEvent!("later");
    await vi.waitFor(() => expect(c.settled()).toBeGreaterThan(before), { timeout: 20_000 });
    expect(c.drives()).toBe(1);
    expect(c.cards).toEqual([]);
    expect(c.notRun()).toEqual([]);
    expect(c.live.listScheduledTasks!()[0]?.notRun).toBeUndefined();
  }, 60_000);

  it("is still allowed after the tree went on, and each time it repeats", async () => {
    const c = await chat();
    await c.say(FIRST_TREE);
    await c.schedule();
    const { id } = await c.live.scheduleTask!({
      prompt: CONTINUE,
      trigger: { kind: "every", intervalMs: 3_000, nextAt: Date.now() + 3_000 },
    });
    await vi.waitFor(() => expect(c.drives()).toBe(2), { timeout: 30_000 });
    expect(c.live.cancelScheduledTask!(id)).toBe(true);
    await vi.waitFor(() => expect(c.settled()).toBeGreaterThan(2), { timeout: 20_000 });
    const before = c.settled();
    expect(c.live.fireSchedulerEvent!("later")).toHaveLength(1);
    await vi.waitFor(() => expect(c.settled()).toBeGreaterThan(before), { timeout: 20_000 });
    expect(c.drives()).toBe(3);
    expect(c.cards).toEqual([]);
    expect(c.notRun()).toEqual([]);
  }, 90_000);

  it("does not run after another task tree started, and says so in the chat and in the list", async () => {
    const c = await chat();
    await c.say(FIRST_TREE);
    const { id } = await c.schedule();
    await c.say(OTHER_TREE);
    expect(c.trees()).toBe(2);
    expect(c.live.fireSchedulerEvent!("later")).toEqual([]);
    expect(c.notRun()).toEqual([
      expect.stringContaining(
        `scheduled task ${id} not run: the plan is not the one it was scheduled for`,
      ),
    ]);
    expect(c.live.listScheduledTasks!()).toEqual([
      expect.objectContaining({ id, status: "fired", notRun: "other-tree" }),
    ]);
    expect(c.drives()).toBe(0);
    // The refused schedule leaves nothing behind for Omega's own prompt, sent when a lane of this chat finishes.
    await c.say(CONTINUE);
    expect(c.drives()).toBe(1);
    expect(c.live.cancelScheduledTask!(id)).toBe(true);
    expect(c.live.listScheduledTasks!().filter(isListedScheduledTask)).toEqual([]);
    expect(c.cards).toEqual([]);
  }, 60_000);

  it("does not run after the permission mode changed", async () => {
    const c = await chat();
    await c.say(FIRST_TREE);
    await c.schedule();
    c.live.setPermissionMode!("auto-edit");
    expect(c.live.fireSchedulerEvent!("later")).toEqual([]);
    expect(c.notRun()).toEqual([
      expect.stringContaining("the permission settings changed after it was scheduled"),
    ]);
    expect(c.live.listScheduledTasks!()[0]?.notRun).toBe("permissions");
    expect(c.drives()).toBe(0);
    expect(c.cards).toEqual([]);
  }, 60_000);

  it("is checked again when its turn starts, because another tree can start while it waits", async () => {
    const c = await chat({ hold: true });
    await c.say(FIRST_TREE);
    await c.schedule();
    c.live.fireSchedulerEvent!("later");
    expect(c.held).toEqual([CONTINUE]);
    await c.say(OTHER_TREE);
    await c.say(c.held[0]!); // settles, so the next queued input can start
    expect(c.notRun()).toHaveLength(1);
    expect(c.live.listScheduledTasks!()[0]?.notRun).toBe("other-tree");
    expect(c.drives()).toBe(0);
    await c.say(CONTINUE); // Omega's own prompt after it, for the tree this chat started
    expect(c.drives()).toBe(1);
    expect(c.cards).toEqual([]);
  }, 60_000);

  it("goes on once after the chat was closed and opened again, and asks in a copy of the folder", async () => {
    const first = await chat();
    await first.say(FIRST_TREE);
    await first.schedule();
    await first.live.shutdown?.();
    const copy = `${ws}-copy`;
    await cp(ws, copy, { recursive: true });
    trust(copy);
    try {
      const copied = await chat({ workspaceRoot: copy, answer: "deny" });
      await copied.fire();
      expect(copied.cards).toEqual([expect.objectContaining({ kind: "orchestration" })]);
      expect(copied.notRun()).toEqual([]);
      await copied.live.shutdown?.();
    } finally {
      await rm(copy, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }

    const later = await chat();
    await later.fire();
    expect(later.drives()).toBe(1);
    expect(later.cards).toEqual([]);
    expect(later.notRun()).toEqual([]);
    await later.live.shutdown?.();

    // The yes was for that run: a task file that is set back asks.
    const file = path.join(ws, ".omega", "scheduled-tasks.json");
    const [task] = JSON.parse(await readFile(file, "utf8")) as ScheduledTask[];
    await writeFile(file, JSON.stringify([{ ...task, status: "waiting" }]));
    const again = await chat({ answer: "deny" });
    await again.fire();
    expect(again.cards).toHaveLength(1);
  }, 90_000);

  it("asks about a schedule that has no saved yes, such as one from an older version", async () => {
    const first = await chat();
    await first.say(FIRST_TREE);
    await first.schedule();
    await first.live.shutdown?.();
    await rm(scheduledContinuationsStorePath({ OMEGA_HOME: home }));
    const later = await chat();
    await later.fire();
    expect(later.cards).toEqual([expect.objectContaining({ kind: "orchestration" })]);
    expect(later.notRun()).toEqual([]);
    expect(later.drives()).toBe(1); // the card was answered "once"
  }, 60_000);
});
