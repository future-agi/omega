import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type RunOutput,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { afterAll, describe, expect, it } from "vitest";
import { CHAT_AGENT_ID } from "../chat/agent-runtime.js";
import { chatCommand } from "../chat-command.js";
import { withFullAnswerNotice } from "./script-answer-notice.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-answer-notice-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TASK = "Ship the release note and the bug list for this month";
const ANSWER = "The team wrote the release note and the bug list.";
// A terminal shows Markdown, so the underscores around both are not looked for.
const FULL = "Verification notice — derived by the Omega runtime from this run's own receipts";
const SHORT = "Note: these parts were not finished";
const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split the note and the bug list",
  subtasks: [
    {
      id: "notes",
      objective: "Write the release note",
      role: "researcher",
      dependsOn: [],
      successCriterion: "names the version",
    },
    {
      id: "bugs",
      objective: "List the bugs fixed this month",
      role: "implementer",
      dependsOn: [],
      successCriterion: "a list",
    },
  ],
});

/** The chat hands its task to a team once; the member that lists the bugs breaks. */
class BrokenMemberProvider implements ModelProvider {
  readonly id = "fixture-broken-member";
  readonly supports = ["text"] as const;
  private readonly emergence = createMockEmergenceProvider();

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const text = request.messages.map((message) => JSON.stringify(message.content)).join(" ");
    if (/ROLE DESCRIPTION:/u.test(text)) return this.emergence.generate(request);
    if (request.agent.id === "society-goal-planner") return { content: PLAN };
    if (request.agent.id === CHAT_AGENT_ID) {
      return request.messages.some((message) => message.role === "tool")
        ? { content: ANSWER }
        : {
            content: "",
            toolCalls: [{ id: "call-1", name: "delegate_to_society", arguments: { task: TASK } }],
          };
    }
    if (text.includes("List the bugs fixed")) throw new Error("the member broke");
    return { content: "Release note." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const call of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall: call };
    if (typeof response.content === "string" && response.content.length > 0)
      yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function* typed(): AsyncGenerator<string> {
  yield TASK;
  yield "/exit";
}

async function stdoutOf(args: readonly string[], isTty: boolean): Promise<string> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const provider = new BrokenMemberProvider();
  const chunks: string[] = [];
  await chatCommand(
    [
      "--dangerously-allow-all-tools",
      "--trust-directory",
      "trusted",
      "--model",
      provider.id,
      ...args,
    ],
    {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      stderr: { write: () => true },
      stdin: typed(),
      isTty,
      color: false,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_CHAT_TOOL_SURFACE: "full",
      },
      workspace: mkdtempSync(path.join(scratch, "ws-")),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
    },
  );
  return chunks.join("");
}

describe("the line above an answer whose team left a part open", () => {
  it.each([
    ["-p in a pipe", ["-p", TASK], false],
    ["-p at a terminal", ["-p", TASK], true],
    ["a chat in a pipe", [], false],
  ] as const)(
    "%s: the full finding",
    async (_name, args, isTty) => {
      const out = await stdoutOf(args, isTty);
      expect(out).toContain(FULL);
      expect(out).toContain(ANSWER);
      expect(out).not.toContain(SHORT);
    },
    120_000,
  );

  it("--json: the full finding stands first in `content`", async () => {
    const out = await stdoutOf(["--json", "-p", TASK], false);
    const turn = out
      .split("\n")
      .filter((line) => line.startsWith('{"turn":'))
      .map((line) => JSON.parse(line) as { content: string })[0]!;
    expect(turn.content.startsWith(`_${FULL}`)).toBe(true);
    expect(turn.content.endsWith(`\n\n${ANSWER}`)).toBe(true);
    expect(out).not.toContain(SHORT);
  }, 120_000);

  it("a line chat at a terminal: the short sentence", async () => {
    const out = await stdoutOf([], true);
    expect(out).toContain(SHORT);
    expect(out).not.toContain(FULL);
  }, 120_000);
});

describe("withFullAnswerNotice", () => {
  const output = (content: RunOutput["content"], qualification?: JsonObject): RunOutput =>
    ({
      content,
      metadata: qualification === undefined ? {} : { societyAnswerQualification: qualification },
    }) as unknown as RunOutput;
  const both = { notice: "_full._", answerNotice: "_short._" };

  it("changes the sentence only where it stands first", () => {
    expect(withFullAnswerNotice(output("_short._\n\nHello _short._", both)).content).toBe(
      "_full._\n\nHello _short._",
    );
    const parts = [
      { type: "text", text: "_short._" },
      { type: "text", text: "Hello" },
    ] as const;
    expect(withFullAnswerNotice(output([...parts], both)).content).toEqual([
      { type: "text", text: "_full._" },
      { type: "text", text: "Hello" },
    ]);
  });

  it("leaves every other answer as it is", () => {
    for (const each of [
      output("Hello"),
      output("Hello _short._", both),
      output("", both),
      output("_short._\n\nHello", { notice: "_full._" }),
      output([{ type: "text", text: "Hello" }], both),
    ])
      expect(withFullAnswerNotice(each)).toBe(each);
  });
});
