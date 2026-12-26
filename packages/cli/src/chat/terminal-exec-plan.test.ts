/**
 * A `terminal_exec` call can give its program and the words one by one, or all in one text. Whoever judges the call has to judge
 * the words that will start, so each of them is compared here with what the tool itself hands to the sandbox.
 */
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCorePersonalTools,
  type JsonObject,
  LocalSandbox,
  type SandboxRunCommand,
  type ToolApprovalRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import {
  inspectBeforeApproval,
  makeChatApproveTool,
  outsideWorkspacePathForWorkspace,
} from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { terminalExecPlanOf } from "./terminal-exec-plan.js";
import { commandsStartedByCall } from "./tool-rule-commands.js";

const FORMS: readonly (readonly [string, (program: string, word: string) => JsonObject])[] = [
  ["one by one", (command, word) => ({ command, args: [word] })],
  ["in one text", (program, word) => ({ command: `${program} ${word}` })],
  [
    "in one text beside empty args",
    (program, word) => ({ command: `${program} ${word}`, args: [] }),
  ],
  ["in one text with quotes", (program, word) => ({ command: `"${program}" "${word}"` })],
  ["in one text with blanks", (program, word) => ({ command: `  ${program}   ${word} ` })],
];

let root: string;
let sandbox: LocalSandbox;
let started: SandboxRunCommand[];
let judged: SandboxRunCommand[];

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-exec-plan-")));
  writeFileSync(path.join(root, "x.js"), "");
  sandbox = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
  started = [];
  judged = [];
  sandbox.run = async (command) => {
    started.push(command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  const inspect = sandbox.inspectCommand.bind(sandbox);
  sandbox.inspectCommand = async (command) => {
    judged.push(command);
    return inspect(command);
  };
});
afterEach(async () => {
  await sandbox.dispose();
  rmSync(root, { recursive: true, force: true });
});

const call = (args: JsonObject): ToolApprovalRequest =>
  asBuiltInCall({
    id: "a",
    callId: "c",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    arguments: args,
    reason: "test",
  });

/** What the tool starts for these arguments. */
async function startedBy(args: JsonObject): Promise<readonly string[]> {
  const tool = createCorePersonalTools().find(({ name }) => name === "terminal_exec")!;
  await tool.execute(args, { sandbox } as never);
  return wordsOf(started.at(-1)!);
}
const wordsOf = ({ command, args = [] }: SandboxRunCommand): readonly string[] => [
  command,
  ...args,
];

/** Whether the chat asks a person in a trusted folder; `asks` is a rule of the person's profile. */
async function asked(args: JsonObject, asks?: string): Promise<boolean> {
  let cards = 0;
  const io = {
    env: {},
    stdout: { write: () => true },
    confirm: async () => {
      cards += 1;
      return false;
    },
    ...(asks === undefined
      ? {}
      : {
          getPermissionProfile: () => ({ tools: { ask: [asks] } }) as unknown as PermissionProfile,
        }),
  };
  const approve = makeChatApproveTool(
    io,
    true,
    sandbox,
    false,
    () => [],
    undefined,
    true,
    () => "default",
    undefined,
    () => true,
  );
  await approve(call(args));
  return cards > 0;
}

describe.each(FORMS)("a program and its words %s", (_name, form) => {
  it("are what starts, and what everybody judges", async () => {
    const words = ["cat", "../note.txt"];
    const args = form("cat", "../note.txt");
    expect(await startedBy(args)).toEqual(words);

    expect(terminalExecPlanOf(args)).toMatchObject({ kind: "argv", argv: words });
    await inspectBeforeApproval(sandbox, call(args));
    expect((await commandsStartedByCall(call(args), sandbox, root)).commands).toContain(
      words.join(" "),
    );
    expect(await asked(args)).toBe(true);
    expect(await asked(args, "terminal_exec")).toBe(true);
    expect(judged.length).toBeGreaterThan(2);
    for (const command of judged) expect(wordsOf(command)).toEqual(words);
  });

  it("ask when they lead outside the folder, and are refused where nobody can be asked", async () => {
    const outside = form("cat", "../note.txt");
    expect(outsideWorkspacePathForWorkspace(call(outside), root)).toBe("../note.txt");
    const web = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      workspaceRoot: root,
    });
    expect((await web(call(outside))).approved).toBe(false);

    const inside = form("cat", "x.js");
    expect(outsideWorkspacePathForWorkspace(call(inside), root)).toBeUndefined();
    expect(await asked(inside)).toBe(false);
    expect((await web(call(inside))).approved).toBe(true);
  });
});

it("a line for a shell is judged as that line", async () => {
  const args = { command: "cat x.js | head ../note.txt" };
  // Windows has no shell of its own for it: there the words are taken as they stand.
  expect(terminalExecPlanOf(args)?.kind).toBe(process.platform === "win32" ? "argv" : "shell");
  expect(outsideWorkspacePathForWorkspace(call(args), root)).toBe("../note.txt");
});

it("nothing starts without a command", () => {
  for (const args of [{}, { command: " " }, { command: 5 }, { args: ["x"] }])
    expect(terminalExecPlanOf(args)).toBeUndefined();
});

/**
 * Who reads the `args` of a call alone judges other words than the ones that start. So whatever file does it has to make a plan
 * of them right there, or write command and words down as one text, which is the same in every form.
 */
it("no source takes the words of a call apart in its own way", () => {
  const readsWords =
    /(?:\barguments\w*|[cC]allArguments)\s*(?:\?\.\s*)?(?:\[\s*["']args["']\s*\]|\.args\b|,\s*["']args["']\s*\))/gu;
  const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
  const own: string[] = [];
  for (const folder of [src, path.join(src, "../../core/src")])
    for (const file of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
      if (!/\.tsx?$/u.test(file) || /\.(?:test|test-helper|fixture)\.tsx?$/u.test(file)) continue;
      const text = readFileSync(path.join(folder, file), "utf8");
      for (const { index } of text.matchAll(readsWords)) {
        const next = text.slice(index, index + 500);
        if (!next.slice(0, 200).includes("Array.isArray")) continue;
        if (!/planTerminalExecCommand\(|\.join\(" "\)/u.test(next)) own.push(file);
      }
    }
  expect(own).toEqual([]);
});
