/** A command of very many words does not run, says why, and the message goes on. A long text in quotes is one word. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type JsonObject,
  type Message,
  type ModelProvider,
  type ToolApprovalRequest,
} from "@omega/core";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { chatTools } from "./agent-runtime.js";
import { makeChatApproveTool, outsideWorkspacePathForWorkspace } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { MOST_WORDS, TOO_MANY_WORDS } from "./line-of-shell.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import { renderToolResultCard } from "./stream-records.js";
import { formatTuiToolNotRun, whyToolDidNotRun } from "./tui/turn-error-copy.js";

let home = "";
let shop = "";
let sandbox: ReadRootSandbox;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-many-words-")));
  shop = path.join(home, "top", "shop");
  mkdirSync(shop, { recursive: true });
  vi.stubEnv("OMEGA_HOME", path.join(home, "omega-home"));
  sandbox = new ReadRootSandbox({ primaryRoot: shop, policyOptions: { confineShell: "off" } });
});
afterEach(async () => {
  await sandbox.dispose();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

let asked = 0;
const chatGate = () => {
  asked = 0;
  return makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: new SessionToolApprovals(),
      confirm: () => Promise.resolve((asked += 1) < 0),
    },
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => true,
  );
};
const webGate = () =>
  createWebApprovalHandler({ trustAllowsAutoApprovals: () => true, workspaceRoot: shop });
const call = (toolName: string, args: JsonObject) =>
  asBuiltInCall({
    id: "r",
    callId: "c",
    toolName,
    arguments: args,
    reason: "asks",
  } as unknown as ToolApprovalRequest);

const words = (count: number, word = "a"): string[] => Array.from({ length: count }, () => word);
const MANY = 200_000;
const line = `cat ${words(MANY).join(" ")}`;
const CALLS: readonly (readonly [string, string, JsonObject])[] = [
  ["a line", "shell", { command: line }],
  ["a line with a pattern behind", "shell", { command: `${line} *` }],
  ["many short commands", "shell", { command: words(MANY / 2, "true;").join(" ") }],
  ["signs without spaces", "shell", { command: `true ${"<>".repeat(MANY / 2)}` }],
  ["a line for a program", "terminal_exec", { command: line }],
  ["a program with arguments", "terminal_exec", { command: "cat", args: words(MANY) }],
  ["a line for a shell", "terminal_exec", { command: "bash", args: ["-lc", line] }],
];

describe("a command of very many words", () => {
  it.each(CALLS)("%s does not run, says why, and nobody is asked", async (_name, tool, args) => {
    const refusal = {
      approved: false,
      reason: TOO_MANY_WORDS,
      metadata: { reasonForModel: expect.stringContaining("several shorter commands") as string },
    };
    expect(await chatGate()(call(tool, args))).toMatchObject(refusal);
    expect(asked).toBe(0);
    expect(await webGate()(call(tool, args))).toMatchObject(refusal);
  });

  it("the person reads why, in a sentence and in a few words", () => {
    const why = `This command is too long to be checked: it has more than ${MOST_WORDS.toLocaleString("en-US")} words. It did not run, and nobody was asked.`;
    const card = formatTuiToolNotRun("shell", TOO_MANY_WORDS) ?? "";
    expect(card.split("\n")[1]).toBe(why);
    expect(whyToolDidNotRun(card)).toBe("too long to be checked");
    const result = { id: "c", name: "shell", ok: false, content: null, error: TOO_MANY_WORDS };
    const plain = (text: string) => text.replace(/[│↳\s]+/gu, " ").trim();
    expect(plain(renderToolResultCard(result))).toBe(`shell was not run ${why}`);
    expect(plain(renderToolResultCard(result, { person: true }))).toBe(
      `Not run (too long to be checked) ${why}`,
    );
  });

  it("the message goes on: the model reads what to do, and its answer comes", async () => {
    const seen: Message[][] = [];
    const model: ModelProvider = {
      id: "stand-in",
      supports: ["text"],
      generate: ({ messages }) => {
        seen.push([...messages]);
        return Promise.resolve(
          seen.length === 1
            ? {
                content: "",
                toolCalls: [{ id: "c1", name: "shell", arguments: { command: line } }],
              }
            : { content: "I do it in parts." },
        );
      },
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(model),
      tools: new ToolRegistry().register(chatTools(model).find(({ name }) => name === "shell")!),
      sandboxFactory: () => sandbox,
      approvalRequired: () => "asks",
      approveTool: chatGate(),
      trace: new InMemoryTraceSink(),
      maxTurns: 3,
    });
    const result = await runtime.run(
      {
        id: "a",
        name: "a",
        model: "stand-in",
        instructions: "Work.",
        tools: ["shell"],
        sandbox: { mode: "local", root: shop },
      },
      { input: "show them" },
    );
    expect(result.content).toBe("I do it in parts.");
    expect(asked).toBe(0);
    const told = JSON.stringify(seen[1]?.filter(({ role }) => role !== "assistant"));
    expect(told).toContain("Do the same work in several shorter commands");
    expect(told).toContain("take that way now");
  });
});

describe("what goes on as before", () => {
  it("a long text in quotes is one word", async () => {
    const long = words(MOST_WORDS + 1).join(" ");
    const text = `echo '${long}'`;
    expect((await chatGate()(call("shell", { command: text }))).approved).toBe(true);
    const args = { command: "echo", args: [long] };
    expect((await chatGate()(call("terminal_exec", args))).approved).toBe(true);
  }, 60_000);

  it("a line with as many words as are checked is read to its end", async () => {
    const most = `echo ${words(MOST_WORDS - 1).join(" ")}`;
    expect((await chatGate()(call("shell", { command: most }))).approved).toBe(true);
    const outside = `cat ${words(MOST_WORDS - 2).join(" ")} ../other`;
    expect(outsideWorkspacePathForWorkspace(call("shell", { command: outside }), shop)).toBe(
      "../other",
    );
  }, 60_000);
});
