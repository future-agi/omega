import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createWebFetchTool,
  type JsonObject,
  type ToolApprovalRequest,
} from "@omega/core";
import { makeChatApproveTool } from "../../approval-gate.js";
import { asBuiltInCall } from "../../built-in-request.test-helper.js";
import { ownField } from "../../../own-fields.js";
import { ReadRootSandbox } from "../../read-root-sandbox.js";
import { SessionToolApprovals } from "../../session-tool-approvals.js";
import type { ChatConfirmRequest } from "../../types.js";
import type { TuiApprovalRequest } from "../types.js";

const SOURCE = Array.from({ length: 40 }, (_, line) => `const value${line} = ${line};`);

/** What a person is asked in a chat, with the request that leads to it. */
const REQUESTS = {
  "one line": [
    "edit_file",
    { path: "src/app.ts", oldString: "value20 = 20", newString: "value20 = 21" },
  ],
  "many lines": [
    "edit_file",
    {
      path: "src/app.ts",
      oldString: SOURCE.slice(10, 22).join("\n"),
      newString: SOURCE.slice(10, 22)
        .map((line) => line.replace("const", "let"))
        .join("\n"),
    },
  ],
  "new file": ["file_write", { path: "src/new.ts", content: `${SOURCE.slice(0, 9).join("\n")}\n` }],
  command: ["shell", { command: "npm install left-pad" }],
  "long command": [
    "shell",
    {
      command: Array.from(
        { length: 9 },
        (_, line) => `node scripts/step-${line}.mjs --out dist/${line}`,
      ).join(" && "),
    },
  ],
  "web page": ["web_fetch", { url: "https://docs.example.com/guides/getting-started?lang=en" }],
  "file outside": [
    "edit_file",
    { path: "../notes/todo.txt", oldString: "milk", newString: "oat milk" },
  ],
  "whole file outside": ["file_write", { path: "../notes/todo.txt", content: "eggs\n" }],
} as const satisfies Record<string, readonly [string, JsonObject]>;

export type SmallWindowCard = keyof typeof REQUESTS | "several files" | "sign-in";
export const SMALL_WINDOW_CARDS: readonly SmallWindowCard[] = [
  ...(Object.keys(REQUESTS) as (keyof typeof REQUESTS)[]),
  "several files",
  "sign-in",
];

/** The cards as the gate asks for them in a folder with a small project, with all their texts. */
export async function cardsOfTheGate(): Promise<Record<SmallWindowCard, TuiApprovalRequest>> {
  const root = path.join(
    realpathSync(mkdtempSync(path.join(tmpdir(), "omega-small-window-"))),
    "shop",
  );
  try {
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src/app.ts"), `${SOURCE.join("\n")}\n`);
    mkdirSync(path.join(root, "../notes"));
    writeFileSync(path.join(root, "../notes/todo.txt"), "bread\nmilk\nsalt\n");
    writeFileSync(path.join(root, "one.jpg"), "x");
    writeFileSync(path.join(root, "two.jpg"), "x");
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "shop", scripts: { test: "vitest run --coverage" } }),
    );
    const asked: ChatConfirmRequest[] = [];
    const web = createWebFetchTool({
      id: "none",
      fetch: async () => {
        throw new Error("unused");
      },
    } as never);
    /** A command is asked about in a folder without trust, where its card says the most. */
    const ask = async (
      calls: readonly (readonly [string, JsonObject])[],
    ): Promise<ChatConfirmRequest> => {
      const trustAllowsAutoApprovals = (): boolean => calls[0]?.[0] !== "shell";
      const answers = new SessionToolApprovals();
      const approve = makeChatApproveTool(
        {
          stdout: { write: () => true },
          sessionToolApprovals: answers,
          env: {},
          confirm: async (request) => {
            asked.push(request);
            return false;
          },
        },
        true,
        new ReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } }),
        false,
        () => [],
        undefined,
        true,
        () => "default",
        () => [],
        trustAllowsAutoApprovals,
      );
      const before = asked.length;
      const reply = calls.map(([name, args], index) => ({
        id: `c${index}`,
        name,
        arguments: args,
      }));
      answers.facts.noteReply(reply as never);
      const [first] = reply;
      const request = {
        id: "r",
        callId: first!.id,
        toolName: first!.name,
        arguments: first!.arguments,
        reason: "asks",
        ...(first!.name === "web_fetch" ? { annotations: ownField(web, "annotations") } : {}),
      } as unknown as ToolApprovalRequest;
      await approve(first!.name === "web_fetch" ? request : asBuiltInCall(request));
      if (asked.length === before)
        throw new Error(`no card for ${first!.name} ${JSON.stringify(first!.arguments)}`);
      return asked.at(-1)!;
    };
    const card = (
      request: ChatConfirmRequest,
      id: string,
      grants = ownField(request, "grants"),
    ): TuiApprovalRequest => ({
      id,
      command: request.outsideFolder?.command ?? request.command,
      ...(request.outsideFolder !== undefined ? { standing: request.outsideFolder.rows } : {}),
      risk: String(request.risk),
      origin: "foreground",
      ...(request.factor !== undefined ? { factor: request.factor } : {}),
      ...(request.kind !== undefined ? { kind: request.kind } : {}),
      ...(request.detail !== undefined ? { detail: request.detail } : {}),
      ...(request.workspaceContained !== undefined
        ? { workspaceContained: request.workspaceContained }
        : {}),
      fromLocalGate: true,
      ...(grants !== undefined ? { allowedDecisions: ["deny", "once", ...grants] } : {}),
      ...(request.yes !== undefined ? { yes: request.yes } : {}),
      allowPermanent: true,
      ...(request.askedForLackOfTrust === true
        ? { askedForLackOfTrust: true, permanentNeedsTrust: true }
        : {}),
      requestedAt: new Date().toISOString(),
    });
    const made: Partial<Record<SmallWindowCard, TuiApprovalRequest>> = {};
    for (const [name, call] of Object.entries(REQUESTS))
      made[name as SmallWindowCard] = card(await ask([call]), name);
    made["several files"] = card(
      await ask([
        ["file_move", { from: "one.jpg", to: "first.jpg" }],
        ["file_move", { from: "two.jpg", to: "second.jpg" }],
      ]),
      "several files",
    );
    made["sign-in"] = {
      id: "sign-in",
      command: "browser login",
      risk: "high",
      kind: "command",
      allowedDecisions: ["deny", "once"],
      takeover: { kind: "browser_login_takeover", loginUrl: "https://example.test/in" },
    };
    return made as Record<SmallWindowCard, TuiApprovalRequest>;
  } finally {
    rmSync(path.dirname(root), { recursive: true, force: true });
  }
}
