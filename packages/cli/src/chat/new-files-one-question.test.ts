/** As this version is delivered: three new files of one answer are one question. The rules of the card are in several-new-files.test.ts. */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest, type ToolCall } from "@omega/core";
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { SessionToolApprovals } from "./session-tool-approvals.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

let shop: string;
beforeEach(() => {
  shop = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), "omega-one-question-"))), "shop");
  mkdirSync(shop);
});
afterEach(() => rmSync(path.dirname(shop), { recursive: true, force: true }));

it.each([true, false])(
  "one card holds all three, and its answer (%s) is for all three",
  async (yes) => {
    const cards: ChatConfirmRequest[] = [];
    const answers = new SessionToolApprovals();
    answers.nextMessage("make me a tiny website for my cafe");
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
    const reply: ToolCall[] = ["index.html", "hours.html", "style.css"].map((file, nth) => ({
      id: `${nth}`,
      name: "file_write",
      arguments: { path: file, content: `text of ${file}\n` },
    }));
    answers.facts.noteReply(reply);
    const said: boolean[] = [];
    for (const { id, name, arguments: args } of reply) {
      const request = {
        id: "r",
        callId: id,
        toolName: name,
        arguments: args,
        reason: "asks",
        annotations: {},
      };
      const { approved } = await approve(asBuiltInCall(request as unknown as ToolApprovalRequest));
      said.push(approved);
      if (approved) writeFileSync(path.join(shop, String(args["path"])), String(args["content"]));
    }
    expect(cards.map(({ command }) => command)).toEqual(["write 3 new files"]);
    expect(said).toEqual([yes, yes, yes]);
  },
);
