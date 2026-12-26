/** The question about a change in the chat without the full screen: a plain yes is for this one, and all edits have their own letter. Nothing is written here. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, type JsonObject, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { undoKeeps } from "./edit-history-recorder.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";

/** Whether an answer comes before the question could be read. */
const typed = vi.hoisted(() => ({ early: false }));
vi.mock("./tui/typing-pause.js", async (original) => ({
  ...(await original<typeof import("./tui/typing-pause.js")>()),
  msSince: () => (typed.early ? 100 : 1_000),
}));
// Commands are held in the folder, as on most computers.
vi.mock("./shell-confinement-posture.js", async (original) => ({
  ...(await original<object>()),
  chatShellUnconfined: () => false,
  chatShellConfined: () => true,
}));

let shop: string;
let answers: SessionToolApprovals;
beforeEach(() => {
  typed.early = false;
  shop = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-edits-first-"))), "shop");
  mkdirSync(path.join(shop, "src"), { recursive: true });
  writeFileSync(path.join(shop, "src/a.js"), "x");
  answers = new SessionToolApprovals();
  answers.nextMessage("change it");
});
afterEach(() => rmSync(path.dirname(shop), { recursive: true, force: true }));

async function ask(
  toolName: string,
  args: JsonObject,
  ...given: string[]
): Promise<{ readonly approved: boolean; readonly questions: readonly string[] }> {
  const waiting = [...given];
  const questions: string[] = [];
  let text = "";
  const approve = makeChatApproveTool(
    {
      stdout: {
        write: (chunk: string) => {
          text += chunk;
          return true;
        },
      } as unknown as NodeJS.WritableStream,
      color: false,
      sessionToolApprovals: answers,
      readControlLine: async () => {
        questions.push(text);
        text = "";
        return waiting.shift();
      },
    },
    true,
    new LocalSandbox(chatSandboxPolicy(shop, { confineShell: "off" })),
    false,
    () => [],
    (file, isChange) => undoKeeps(shop, file, isChange),
    true,
    undefined,
    () => [],
    () => true,
  );
  const request = { id: "r", callId: "x", toolName, arguments: args, reason: "asks" };
  const { approved } = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
  return { approved, questions };
}
const WRITE: [string, JsonObject] = ["file_write", { path: "src/b.js", content: "y" }];
const EDIT: [string, JsonObject] = [
  "edit_file",
  { path: "src/a.js", oldString: "x", newString: "y" },
];

describe.each([
  ["a new file", WRITE],
  ["a changed file", EDIT],
])("the question about %s", (_name, call) => {
  it("says which key gives what", async () => {
    const { questions } = await ask(...call, "n");
    expect(questions[0]).toContain("[s]");
    expect(questions[0]).toMatch(/\[y\]es|\[o\] once/u);
    expect(questions[0]).toContain("all edits, new files and renames in shop, in this chat");
  });

  it.each([
    ["y", true, false],
    ["yes", true, false],
    ["s", true, true],
    ["session", true, true],
    ["n", false, false],
    ["", false, false],
    ["no", false, false],
  ])("%j", async (answer, approved, all) => {
    expect((await ask(...call, answer)).approved).toBe(approved);
    expect(answers.editFolders).toEqual(all ? [shop] : []);
  });

  it.each(["s", "session", "2"])(
    "takes no %s from before the question could be read",
    async (answer) => {
      typed.early = true;
      const { approved, questions } = await ask(...call, answer);
      expect(approved).toBe(false);
      expect(questions).toHaveLength(2);
      expect(answers.editFolders).toEqual([]);
    },
  );
});
