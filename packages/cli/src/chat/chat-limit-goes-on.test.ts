/**
 * `--max-budget-usd` stops a chat. What a person or a script reads then names the command that goes on with this chat, and
 * that command does: the message it was working on is saved, with a limit above what is spent.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import {
  CHAT_HARD_BUDGET_EXIT_CODE,
  ChatHardBudgetExceededError,
  createChatHardBudgetController,
  goOnWithNewLimit,
} from "./hard-budget.js";
import { rememberLaunch } from "./go-on-command.js";
import { formatTuiTurnError } from "./tui/turn-error-copy.js";
import { knownTurnFailureHeadline } from "./turn-failure-headlines.js";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Every answer costs 0.60 dollars. The first one asks for a tool, so the message needs a second call. */
function paidModel() {
  const sent: string[] = [];
  const provider: ModelProvider = {
    id: "gpt-4.1",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      sent.push(JSON.stringify(request.messages));
      const usage = { inputTokens: 300_000, outputTokens: 10, totalTokens: 300_010 };
      return sent.length === 1
        ? { content: "", toolCalls: [{ id: "call_1", name: "look_it_up", arguments: {} }], usage }
        : { content: `answer ${sent.length}`, usage };
    },
  };
  return { provider, sent };
}

async function chat(args: readonly string[], home: string, provider: ModelProvider) {
  let text = "";
  const code = await chatCommand([...args], {
    stdin: (async function* () {})(),
    stdout: { isTTY: false, write: (chunk: string) => ((text += chunk), true) },
    provider,
    env: { ...process.env, OMEGA_HOME: home },
  });
  return { code, text };
}

describe("a chat goes on after its cost limit", () => {
  it.each([
    ["in plain text", []],
    ["with --json", ["--json"]],
  ])(
    "the command a script is given goes on with the message that was stopped, %s",
    async (_name, flags) => {
      const folder = mkdtempSync(path.join(tmpdir(), "omega chat limit-"));
      folders.push(folder);
      const { provider, sent } = paidModel();
      const start = ["--no-tui", "--lean", "--no-learning", ...flags];
      const stopped = await chat(
        [
          "--model",
          "gpt-4.1",
          "--workspace",
          folder,
          "--max-budget-usd",
          "0.5",
          ...start,
          "-p",
          "find the blue horse",
        ],
        folder,
        provider,
      );
      expect(stopped.code).toBe(CHAT_HARD_BUDGET_EXIT_CODE);
      expect(sent).toHaveLength(1);
      const words =
        flags.length === 0
          ? stopped.text
          : (JSON.parse(stopped.text.trim().split("\n").at(-1)!) as { error: string }).error;
      expect(words).toContain(
        "Cost limit reached ($0.60 of $0.50 used), so no further call was sent. This chat is saved.",
      );

      const command =
        /omega chat (--session \S+ .* --max-budget-usd 1\.2 -p "<next message>")/u.exec(words)?.[1];
      expect(command).toBeDefined();
      const typed = command!.match(/"[^"]*"|\S+/gu)!.map((word) => word.replace(/^"|"$/gu, ""));
      const next = await chat([...typed.slice(0, -1), "and its rider", ...start], folder, provider);
      expect(next.code).toBe(0);
      expect(sent).toHaveLength(2);
      expect(sent[1]).toContain("find the blue horse");
      expect(sent[1]).toContain("and its rider");
      // The reason stays in the chat, the way on does not: it is done.
      expect(sent[1]).toContain(
        "Turn failed: Cost limit reached ($0.60 of $0.50 used), so no further call was sent",
      );
      expect(sent[1]).not.toContain("start again");
    },
    30_000,
  );

  it("a person is given --continue, with the options the chat was started with", () => {
    rememberLaunch([], {});
    expect(goOnWithNewLimit(10)).toBe(
      "This chat is saved. To go on with it, start again with a new limit, which counts from zero: omega chat --continue --max-budget-usd 10",
    );
    rememberLaunch(
      ["--model", "gpt-4.1", "--max-budget-usd", "5", "--backend=openai", "--workspace", "my work"],
      {},
    );
    expect(goOnWithNewLimit(10)).toMatch(
      /: omega chat --continue --model gpt-4\.1 --backend openai --workspace "my work" --max-budget-usd 10$/u,
    );
  });

  it.each([
    [5, 2_510_000, "$5.02 of $5.00", 10],
    [5, 6_000_000, "$12.00 of $5.00", 24],
    [0.003, 1_500, "$0.003 of $0.003", 0.006],
  ])(
    "the new limit is above what is set and what is spent (%s dollars)",
    (budgetUsd, inputTokens, used, higher) => {
      const budget = createChatHardBudgetController({
        budgetUsd,
        getContext: () => ({ providerId: "openai", model: "gpt-4.1" }),
        goOn: (limitUsd) => `The next one: ${limitUsd}`,
      });
      budget.recordUsage({ inputTokens, outputTokens: 0 });
      expect(budget.exceededError()?.message).toBe(
        `Cost limit reached (${used} used), so no further call was sent. The next one: ${higher}`,
      );
    },
  );

  it("the full screen says that the limit is reached and gives the command, not another model", () => {
    rememberLaunch([], {});
    const stop = new ChatHardBudgetExceededError(
      5,
      5.02,
      `Cost limit reached ($5.02 of $5.00 used), so no further call was sent. ${goOnWithNewLimit(10)}`,
    );
    for (const error of [stop, new Error("Model provider openai failed", { cause: stop })]) {
      const lines = formatTuiTurnError(error).split("\n");
      expect(lines).toEqual([
        "Message stopped: the cost limit of this chat is reached.",
        "$5.02 of $5.00 used, so no further call was sent. This chat is saved. To go on with it, start again with a new limit, which counts from zero: omega chat --continue --max-budget-usd 10",
        "[TUI-TURN-001]",
      ]);
      expect(knownTurnFailureHeadline(lines[0]!)).toBe(lines[0]);
    }
  });

  it("a model the limit cannot count is named, with what to do", () => {
    const budget = createChatHardBudgetController({
      budgetUsd: 5,
      getContext: () => ({ providerId: "acme", model: "acme-1" }),
    });
    let refusal: unknown;
    try {
      budget.beforeCall({ providerId: "acme", model: "acme-1" });
    } catch (error) {
      refusal = error;
    }
    const [headline, words] = formatTuiTurnError(refusal).split("\n");
    expect(headline).toBe("Message stopped: the cost limit of this chat cannot count this model.");
    expect(words).toContain("acme-1");
    expect(words).toContain("Use a model with a known price, or start without --max-budget-usd");
  });
});
