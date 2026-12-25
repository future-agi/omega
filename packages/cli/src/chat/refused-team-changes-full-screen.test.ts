/** After the "no" at a team's change card, in the full-screen chat, with the team inside a task tree. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./tui/types.js";

const PARTS = ["one", "two"] as const;
const TREE = JSON.stringify({
  mode: "tree",
  rationale: "One team, then a short closing step.",
  nodes: [
    {
      id: "team",
      title: "Write the parts",
      objective: "Write one.txt and two.txt.",
      role: "integrator",
      lane: "society",
      dependsOn: [],
      successCriteria: ["Both parts are written."],
      expectedEvidence: ["files"],
    },
    {
      id: "close",
      title: "Close",
      objective: "Say what was done.",
      role: "owner",
      lane: "direct",
      dependsOn: ["team"],
      successCriteria: ["It is said."],
      expectedEvidence: ["text"],
    },
  ],
});

/** The lead runs a task tree with one team, then the calls it was given, one after the other. */
class Lead implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  results: string[] = [];
  constructor(private readonly calls: readonly Omit<ToolCall, "id">[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = (content: unknown): string =>
      typeof content === "string" ? content : JSON.stringify(content);
    const all = [
      request.agent.instructions ?? "",
      ...request.messages.map(({ content }) => text(content)),
    ].join("\n");
    if (all.includes("VERDICT:"))
      return {
        content:
          'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}',
      };
    if (request.agent.id === "chat-metacognition-monitor")
      return { content: JSON.stringify({ confidence: 0.8, rationale: "on track" }) };
    if (request.agent.id === "omega-chat-task-planner") return { content: TREE };
    if (/Propose the specialist roster|You staff a small specialist team/u.test(all))
      return { content: "writer-one, writer-two" };
    if (/You are the planner for a society/u.test(all))
      return {
        content: JSON.stringify({
          mode: "society",
          rationale: "independent parts",
          subtasks: PARTS.map((part) => ({
            id: part,
            objective: `Do part <${part}>`,
            role: "implement",
            dependsOn: [],
            successCriterion: `part ${part} is done`,
          })),
        }),
      };
    const part = PARTS.find((each) => all.includes(`Assigned society subtask:\nDo part <${each}>`));
    if (part !== undefined)
      return request.messages.some(({ role }) => role === "tool")
        ? { content: `Part ${part} is finished.` }
        : {
            content: "",
            toolCalls: [
              {
                id: `write-${part}`,
                name: "file_write",
                arguments: { path: `${part}.txt`, content: `${part} by a member\n` },
              },
            ],
          };
    if (request.tools.some(({ name }) => name === "file_write") && /START THE TREE/u.test(all)) {
      const done = request.messages.filter(({ role }) => role === "tool");
      this.results = done.map(({ content }) => text(content));
      const next = [
        {
          name: "run_task_tree",
          arguments: {
            task: "Write one.txt and two.txt with a team.",
            route: "society",
            maxLaunches: 1,
          },
        },
        ...this.calls,
      ][done.length];
      return next === undefined
        ? { content: "The turn is over." }
        : { content: "", toolCalls: [{ id: `lead-${done.length}`, ...next } as ToolCall] };
    }
    return { content: "A short, finished contribution with its evidence." };
  }
}

const roots: string[] = [];
let live: ChatTuiController | undefined;
afterEach(async () => {
  await (live?.shutdown?.() ?? Promise.resolve(live?.stop()));
  live = undefined;
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

async function turn(input: {
  mode?: string;
  rule?: string;
  team: "deny" | "once";
  calls: readonly Omit<ToolCall, "id">[];
  args?: readonly string[];
  fetchCard?: "once";
  onTeamCard?: () => void;
}) {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-refused-team-")),
    home = mkdtempSync(path.join(tmpdir(), "omega-refused-team-home-"));
  roots.push(ws, home);
  execFileSync("git", ["-C", ws, "init", "--quiet"], { stdio: "ignore" });
  vi.stubEnv("OMEGA_HOME", path.join(home, "omega"));
  vi.stubEnv("OMEGA_OFFLINE", "1");
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  mkdirSync(path.join(ws, "src"));
  writeFileSync(path.join(ws, "src/keep.txt"), "keep\n");
  recordDirectoryTrustDecision({
    workspaceRoot: ws,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env: process.env,
  });
  if (input.rule !== undefined)
    saveApprovalRule({ workspaceRoot: ws, pattern: input.rule, sessionId: "fixture-trusted" });
  expect(loadApprovalRules(ws).chainOk).toBe(true);
  const provider = new Lead(input.calls),
    messages: TuiMessage[] = [],
    status: Partial<TuiStatus>[] = [],
    cards: string[] = [],
    after: string[] = [];
  let answered = false;
  live = createLiveTuiController({
    io: {
      provider,
      memory: new InMemoryMemoryStore(),
      workspace: ws,
      env: process.env,
      fetch: (async () =>
        new Response(JSON.stringify({ value: 42 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    },
    args: [
      "--model",
      "fixture",
      "--max-retries",
      "0",
      "--no-society-auto",
      "--no-society-roster-seed",
      "--society-member-copies",
      ...(input.mode === "full-access" ? ["--full-access"] : []),
      ...(input.args ?? []),
    ],
    workspaceRoot: ws,
  });
  const handlers: TuiEventHandlers = {
    onMessage: (message) => {
      messages.push(message);
    },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {},
    onStatus: (next) => {
      status.push(next);
    },
    onApproval: (request) => {
      if (/^apply \d/u.test(request.command)) {
        cards.push(request.command);
        answered = true;
        live!.resolveApproval(request.id, input.team);
        input.onTeamCard?.();
        return;
      }
      if (answered) after.push(request.command);
      live!.resolveApproval(
        request.id,
        answered &&
          !(input.fetchCard === "once" && !request.command.startsWith("write fetched response"))
          ? "deny"
          : "once",
      );
    },
  };
  await live.start(handlers);
  live.setWorkflowMode?.("direct");
  live.submit("START THE TREE: write one.txt and two.txt with a team.");
  await vi.waitFor(
    () =>
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true),
    { timeout: 60_000 },
  );
  const say = JSON.stringify(
    {
      teamCards: cards,
      askedAfter: after,
      results: provider.results.map((each) => each.slice(0, 260)),
      system: messages
        .filter(({ role }) => role === "system")
        .map(({ text }) => text.slice(0, 200)),
    },
    null,
    1,
  );
  return {
    ws,
    cards,
    after,
    results: provider.results,
    messages,
    say,
    has: (file: string) => existsSync(path.join(ws, file)),
  };
}

const COPY = {
  name: "terminal_exec",
  arguments: { command: "cp", args: ["src/keep.txt", "one.txt"] },
};
const RULE = "cp src/keep.txt one.txt";

describe("after the no at the change card of a team inside a task tree", () => {
  it.each(["default", "full-access"])(
    "every edit and command asks, in %s",
    async (mode) => {
      const got = await turn({
        mode,
        team: "deny",
        calls: [
          COPY,
          { name: "shell", arguments: { command: "cp src/keep.txt two.txt" } },
          { name: "file_write", arguments: { path: "three.txt", content: "x\n" } },
        ],
      });
      expect(got.cards, got.say).toHaveLength(1);
      expect(got.after, got.say).toEqual(["cp src/keep.txt one.txt", "write three.txt"]);
      expect([got.has("one.txt"), got.has("two.txt"), got.has("three.txt")], got.say).toEqual([
        false,
        false,
        false,
      ]);
    },
    90_000,
  );

  it.each(["default", "full-access"])(
    "a command with a saved approval asks too, in %s",
    async (mode) => {
      const got = await turn({ mode, rule: RULE, team: "deny", calls: [COPY] });
      expect(got.cards, got.say).toHaveLength(1);
      expect(got.results, got.say).toHaveLength(2);
      expect(got.after, got.say).toHaveLength(1);
      expect(got.has("one.txt"), got.say).toBe(false);
    },
    90_000,
  );

  it("a fetched page is not saved in the folder without a yes, in full access", async () => {
    const got = await turn({
      mode: "full-access",
      team: "deny",
      fetchCard: "once",
      calls: [{ name: "web_fetch", arguments: { url: "https://fixture.example/1.json" } }],
    });
    expect({
      asked: got.after.some((each) => each.startsWith("write fetched response")),
      saved: got.has(".omega-artifacts/web-fetch"),
    }).toEqual({ asked: true, saved: false });
  }, 90_000);

  it("one line says it, with the folder of the team's files", async () => {
    const got = await turn({ mode: "full-access", team: "deny", calls: [] });
    const lines = got.messages.filter(
      ({ role, text }) => role === "system" && text.startsWith("You refused the team's changes"),
    );
    expect(lines, got.say).toHaveLength(1);
    expect(existsSync(/stay at (\S+?)\. Until/u.exec(lines[0]!.text)![1]!), lines[0]!.text).toBe(
      true,
    );
  }, 90_000);
});
