/** The gate asks once for the edits of one answer. The rules of the card are in several-changed-files.test.ts. */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest, type ToolCall } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

// Each question here has been read before it is answered.
vi.mock("./tui/typing-pause.js", async (original) => ({
  ...(await original<typeof import("./tui/typing-pause.js")>()),
  msSince: () => 1_000,
}));

let shop: string;
const at = (name: string): string => path.join(shop, name);
beforeEach(() => {
  shop = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-one-edit-"))), "shop");
  mkdirSync(shop);
  for (const name of ["a.js", "b.js", "c.js"]) writeFileSync(at(name), "call(oldName);\n");
});
afterEach(() => rmSync(path.dirname(shop), { recursive: true, force: true }));

const REPLY: ToolCall[] = ["a.js", "b.js", "c.js"].map((file, nth) => ({
  id: `${nth}`,
  name: "edit_file",
  arguments: { path: file, oldString: "oldName", newString: "newName" },
}));
/** The answer's edits in their turn; `between` happens before the turn of the second. */
async function play(yes: boolean, between = (): void => undefined) {
  const cards: ChatConfirmRequest[] = [];
  const answers = new SessionToolApprovals();
  answers.nextMessage("rename oldName to newName everywhere");
  const io = {
    stdout: { write: () => true },
    sessionToolApprovals: answers,
    confirm: async (card: ChatConfirmRequest) => {
      cards.push(card);
      if (!yes) card.reportDecline?.("denied");
      card.onAnswerForAll?.(yes);
      return yes;
    },
  } as unknown as ChatCommandIo;
  const approve = makeChatApproveTool(
    io,
    true,
    new LocalSandbox(chatSandboxPolicy(shop, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    true,
    () => "default",
    () => [],
    () => true,
  );
  answers.facts.noteReply(REPLY);
  const said: string[] = [];
  for (const { id, name, arguments: args } of REPLY) {
    if (id === "1") between();
    const request = {
      id: "r",
      callId: id,
      toolName: name,
      arguments: args,
      reason: "asks",
      annotations: {},
    };
    const { approved, reason } = await approve(
      asBuiltInCall(request as unknown as ToolApprovalRequest),
    );
    said.push(approved ? "yes" : (reason ?? ""));
    const file = at(String(args["path"]));
    if (approved) writeFileSync(file, readFileSync(file, "utf8").replace("oldName", "newName"));
  }
  return { cards: cards.map(({ command }) => command), said };
}

it("one yes is for all three", async () => {
  expect(await play(true)).toEqual({ cards: ["edit 3 files"], said: ["yes", "yes", "yes"] });
});

it("one no is for all three, and each refusal names its file", async () => {
  const { cards, said } = await play(false);
  expect(cards).toEqual(["edit 3 files"]);
  expect(said).toEqual(
    ["a.js", "b.js", "c.js"].map((file) =>
      expect.stringMatching(new RegExp(`^Declined: .*${file}`, "u")),
    ),
  );
});

it("a file that was changed meanwhile is asked about again, and the one behind it is not", async () => {
  const { cards } = await play(true, () => writeFileSync(at("b.js"), "mine();\ncall(oldName);\n"));
  expect(cards[0]).toBe("edit 3 files");
  expect(cards).toHaveLength(2);
});
