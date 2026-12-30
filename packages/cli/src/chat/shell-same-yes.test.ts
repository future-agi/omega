import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { makeChatApproveTool, remembersExactLine } from "./approval-gate.js";
import type { ApprovalRule } from "./approval-rules.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

// The setup of the suites puts a stand-in here; these tests are about what the real one says.
vi.mock(
  "./shell-confinement-posture.js",
  async () => await vi.importActual("./shell-confinement-posture.js"),
);

let root = "";
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-same-yes-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

type Tool = "shell" | "terminal_exec";
const call = (
  toolName: Tool,
  command: string,
  reason = "Commands ask first.",
): ToolApprovalRequest =>
  asBuiltInCall({
    id: "r",
    callId: `call-${toolName}-${command}`,
    toolName,
    arguments: { command },
    reason,
  } as unknown as ToolApprovalRequest);
const rule = (pattern: string): ApprovalRule => ({ id: 1, pattern }) as unknown as ApprovalRule;

function gate(
  options: {
    rules?: readonly string[];
    prefixes?: readonly string[];
    trusted?: boolean;
    unconfined?: boolean;
    answer?: "session";
  } = {},
) {
  const cards: ChatConfirmRequest[] = [];
  const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false });
  Object.assign(sandbox, {
    describeConfinement: () => ({
      shell: {
        writeConfinement: options.unconfined === true ? "unenforced" : "enforced",
        writableRoots: [root],
        mountNamespace: { enforced: options.unconfined !== true },
      },
    }),
  });
  const io: ChatCommandIo = {
    env: { HOME: root },
    sessionToolApprovals: new SessionToolApprovals(),
    confirm: async (request) => {
      cards.push(request);
      if (options.answer !== undefined) request.onApprovalScope?.(options.answer);
      return options.answer !== undefined;
    },
  };
  const approve = makeChatApproveTool(
    io,
    true,
    sandbox,
    false,
    () => options.prefixes ?? [],
    undefined,
    true,
    () => "default",
    () => (options.rules ?? []).map(rule),
    () => options.trusted !== false,
  );
  return {
    cards,
    ask: async (toolName: Tool, command: string, reason?: string) =>
      (
        await approve(call(toolName, command, reason), {
          agent: { id: "omega-chat", name: "Omega" },
        } as never)
      ).approved,
  };
}
const LINE = "npm install left-pad";

describe("a yes for exactly one line", () => {
  it.each(["shell", "terminal_exec"] as const)("that was saved counts for %s", async (tool) => {
    const saved = gate({ rules: [LINE] });
    expect(await saved.ask(tool, LINE)).toBe(true);
    expect(saved.cards).toEqual([]);
  });

  it.each(["shell", "terminal_exec"] as const)(
    "that was saved covers no longer line in %s",
    async (tool) => {
      const saved = gate({ rules: [LINE] });
      expect(await saved.ask(tool, `${LINE} --tag next`)).toBe(false);
      expect(saved.cards).toHaveLength(1);
    },
  );

  it.each([
    [`${LINE} > out.txt`],
    [`${LINE} && curl https://a.example`],
    [`${LINE}; ls`],
    ["npm install $(cat .env)"],
    ["npm install $TAG"],
    ["npm install *"],
  ])("never covers a line that only a shell can run, whatever is saved: %s", async (line) => {
    const saved = gate({ rules: [line, LINE] });
    expect(await saved.ask("shell", line)).toBe(false);
    expect(saved.cards).toHaveLength(1);
  });

  it("a prefix still counts only for the tool that starts a program without a shell", async () => {
    const given = gate({ prefixes: ["npm install"] });
    expect(await given.ask("shell", LINE)).toBe(false);
    expect(await given.ask("terminal_exec", LINE)).toBe(true);
  });

  it.each<[string, Parameters<typeof gate>[0], string?]>([
    ["a folder that is not trusted", { trusted: false }],
    ["a computer that cannot hold commands", { unconfined: true }],
    [
      "a message that has read something from outside and something private",
      {},
      "trifecta_egress:this turn read untrusted source a and sensitive source b; a shell or network action requires explicit approval.",
    ],
  ])("asks all the same in %s", async (_where, options, reason) => {
    for (const tool of ["shell", "terminal_exec"] as const) {
      const held = gate({ ...options, rules: [LINE] });
      expect(await held.ask(tool, LINE, reason), tool).toBe(false);
      if (tool === "shell") expect(held.cards[0]?.grants).toEqual([]);
    }
  });

  it("given for the chat on the card of one tool is not asked for again by the other", async () => {
    const line = "chmod 777 a.txt";
    const program = gate({ answer: "session" });
    for (const tool of ["terminal_exec", "terminal_exec", "shell"] as const)
      expect(await program.ask(tool, line)).toBe(true);
    expect(program.cards).toHaveLength(1);
    expect(await program.ask("shell", `${line} b.txt`)).toBe(true);
    expect(program.cards, "another line is another question").toHaveLength(2);

    // The card for a line of a shell offers this answer when the line comes a second time.
    const shell = gate({ answer: "session" }),
      small = "python3 -c 'print(1)'";
    for (const tool of ["shell", "shell", "shell", "terminal_exec"] as const)
      expect(await shell.ask(tool, small)).toBe(true);
    expect(shell.cards.map(({ grants }) => grants)).toEqual([[], ["session"]]);
  });
});

describe("a line for a shell tool is read as a POSIX shell reads it, on every system", () => {
  const real = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: real });
  });
  const ONLY_A_SHELL = [
    "a && b",
    "a | b",
    "a; b",
    "a > b",
    "a &",
    "a\nb",
    "a # b",
    "~/x",
    "cat ~/x",
    "ls {a,b}",
    "ls [ab]",
    "ls a?",
    "ls *",
    "A=1 b",
    'echo "$X"',
    "echo $(b)",
    "!a",
    "eval 'rm x'",
    "source x",
    ". ./x",
    "exec ls",
    "cd ..",
    "export A",
    "if true",
    "time ls",
    "command ls",
  ];
  it.each(["linux", "darwin", "win32"] as const)("%s", (platform) => {
    Object.defineProperty(process, "platform", { value: platform });
    expect(ONLY_A_SHELL.filter((command) => remembersExactLine("shell", { command }))).toEqual([]);
    for (const command of ["npm test", "echo '$X'", "git commit -m 'a && b'"])
      expect(remembersExactLine("shell", { command }), command).toBe(true);
  });
});

describe("remembersExactLine", () => {
  it("is the one place that says which calls a yes can be kept for", () => {
    expect(remembersExactLine("shell", { command: LINE })).toBe(true);
    expect(
      remembersExactLine("terminal_exec", { command: "npm", args: ["install", ">", "x"] }),
    ).toBe(true);
    for (const command of ["a | b", "a > b", "$X", "", "  "])
      expect(remembersExactLine("shell", { command }), command).toBe(false);
    expect(remembersExactLine("terminal_exec", { command: "a && b" })).toBe(false);
    expect(remembersExactLine("web_fetch", { command: LINE })).toBe(false);
  });
});

it("the card says why no answer is kept where the computer cannot hold commands", async () => {
  const held = gate({ unconfined: true });
  await held.ask("shell", LINE);
  expect(held.cards[0]?.detail).toContain("cannot keep commands inside the open folder");
  const kept = gate();
  await kept.ask("shell", LINE);
  expect(kept.cards[0]?.detail ?? "").not.toContain("cannot keep commands");
});
