/**
 * Every answer that a command's card offers is kept: the same command does not ask again in the way that answer promised,
 * in this chat for the second choice and after a restart for the third. Nothing is run.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import type { ChatConfirmRequest } from "./types.js";

vi.mock("./shell-confinement-posture.js", async () => ({
  ...(await vi.importActual<object>("./shell-confinement-posture.js")),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));
import {
  looksOpaqueOrEgressCapable,
  looksUnclassifiedDestructive,
  makeChatApproveTool,
} from "./approval-gate.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

type Answer = "once" | "session" | "always";
let base: string;
let root: string;
let cards: ChatConfirmRequest[];
let answers: SessionToolApprovals;
let answer: Answer;

/** A new project with nothing remembered. */
function newProject(): void {
  root = realpathSync(mkdtempSync(path.join(base, "shop-")));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "notes.txt"), "x");
  writeFileSync(path.join(root, "src", "a.js"), "");
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "shop", scripts: { test: "vitest run" } }),
  );
  symlinkSync(path.join(base, "outside.txt"), path.join(root, "link.txt"));
  execFileSync("git", ["init", "-q", root]);
  vi.stubEnv("OMEGA_HOME", mkdtempSync(path.join(base, "omega-")));
  answers = new SessionToolApprovals();
  cards = [];
}
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-hold-")));
  writeFileSync(path.join(base, "outside.txt"), "x");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

/** The answers of a card as the full-screen chat shows them; a line-mode card shows the second one the same way. */
function offeredOn(card: ChatConfirmRequest): Answer[] {
  const may = (one: "session" | "always"): boolean =>
    card.grants === undefined || card.grants.includes(one);
  const exact =
    !looksUnclassifiedDestructive(card.command) && !looksOpaqueOrEgressCapable(card.command);
  return [
    ...(may("session") && card.onApprovalScope !== undefined ? (["session"] as const) : []),
    ...(may("always") && (card.keepRules !== undefined || exact) ? (["always"] as const) : []),
  ];
}

/** Keeps the answer as the full-screen chat does. */
function keep(card: ChatConfirmRequest, chosen: Answer): void {
  if (chosen === "once") return;
  void card.onApprovalScope?.(chosen);
  if (chosen !== "always") return;
  for (const pattern of card.keepRules ?? [])
    saveApprovalRule({ workspaceRoot: root, pattern, kind: "command-prefix", sessionId: "s" });
  if (card.keepRules === undefined)
    saveApprovalRule({ workspaceRoot: root, pattern: card.command, sessionId: "s" });
}

async function asks(tool: string, args: JsonObject, trusted: boolean): Promise<boolean> {
  const before = cards.length;
  const approve = makeChatApproveTool(
    {
      stdout: { write: () => true },
      sessionToolApprovals: answers,
      confirm: async (card) => {
        cards.push(card);
        keep(card, answer);
        return true;
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    true,
    undefined,
    () => loadApprovalRules(root).rules,
    () => trusted,
  );
  const request = { id: "r", callId: "c", toolName: tool, arguments: args, reason: "asks" };
  const decision = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  expect(decision.approved).toBe(true);
  return cards.length > before;
}

const shell = (command: string): readonly [string, JsonObject] => ["shell", { command }];
const exec = (command: string, args: string[], more: JsonObject = {}) =>
  ["terminal_exec", { command, args, ...more }] as const;

describe.each([
  ["a trusted folder", true],
  ["a folder answered with ask me", false],
])("in %s", (_name, trusted) => {
  it.each([
    ["a script", shell("npm test"), [], ["session", "always"]],
    ["a script with its words apart", exec("npm", ["test"]), [], ["session", "always"]],
    ["a file that is made", shell("touch src/new.js"), ["session"], ["session"]],
    ["an install", shell("npm install"), [], []],
    ["an install with its words apart", exec("npm", ["install"]), [], []],
    ["a line that publishes, words apart", exec("npx", ["changeset", "publish"]), [], []],
    [
      "a command with its words apart",
      exec("chmod", ["777", "notes.txt"]),
      ["session", "always"],
      [],
    ],
    ["the same as one line", shell("chmod 777 notes.txt"), [], []],
    ["a place outside", shell("chmod 777 ../outside.txt"), [], []],
    ["a place outside, words apart", exec("chmod", ["777", "../outside.txt"]), [], []],
    ["a link that leads outside", exec("cat", ["link.txt"]), [], []],
    ["input for a program", exec("bash", [], { stdin: "echo one" }), [], []],
    ["a line nobody can read to its end", exec("bash", ["-c", "$X notes.txt"]), [], []],
  ] as const)("%s", async (_what, [tool, args], whenTrusted, whenAsked) => {
    newProject();
    answer = "once";
    const card = (await asks(tool, args, trusted)) ? cards[0]! : undefined;
    const offered = card === undefined ? [] : offeredOn(card);
    expect(offered).toEqual(trusted ? whenTrusted : whenAsked);
    for (const chosen of offered) {
      newProject();
      answer = chosen;
      expect(await asks(tool, args, trusted)).toBe(true);
      expect(await asks(tool, args, trusted), `the same command after "${chosen}"`).toBe(false);
      if (chosen !== "always") continue;
      answers = new SessionToolApprovals(); // Omega was closed and started again, or the chat was resumed
      expect(await asks(tool, args, trusted), "the same command in the next chat").toBe(false);
    }
  });
});
