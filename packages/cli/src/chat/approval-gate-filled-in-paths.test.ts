/** A path counts as outside the workspace by where it leads, also when the shell fills in a part of it. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { inspectBeforeApproval, makeChatApproveTool } from "./approval-gate.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatConfirmRequest } from "./types.js";

let root = "";
let sandbox: LocalSandbox;
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-filled-in-")));
  await mkdir(path.join(root, "src"));
  for (const file of ["a.txt", "b.txt", "src/a.txt"]) await writeFile(path.join(root, file), "x\n");
  const policy = chatSandboxPolicy(root, { confineShell: "off" });
  // With a runtime directory every host gives commands a temp directory of the sandbox's own.
  sandbox = new LocalSandbox({ ...policy, env: { ...policy.env, XDG_RUNTIME_DIR: root } });
});
afterAll(async () => {
  await sandbox.dispose();
  await rm(root, { recursive: true, force: true });
});

const call = (command: string): ToolApprovalRequest =>
  asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test approval",
  });
/** What `omega chat` does: the card it shows, or undefined when the command runs without one. */
async function card(command: string): Promise<ChatConfirmRequest | undefined> {
  const asked: ChatConfirmRequest[] = [];
  const confirm = async (request: ChatConfirmRequest) => (asked.push(request), false);
  const approve = makeChatApproveTool(
    { confirm, workspace: root },
    false,
    sandbox,
    true,
    () => [],
    undefined,
    undefined,
    undefined,
    undefined,
    () => true,
  );
  await approve(call(command));
  return asked[0];
}
const web = (command: string) =>
  createWebApprovalHandler({
    trustAllowsAutoApprovals: () => true,
    workspaceRoot: root,
    inspect: (request) => inspectBeforeApproval(sandbox, request),
  })(call(command));

describe("a path that the shell fills in", () => {
  it.each([
    "D=src; cat $D/a.txt",
    'F=a; cat "$PWD/$F.txt"',
    "cat {a,b}.txt",
    "cat src/*.txt",
    'P=x; sed -n "/$P/p" a.txt',
    'P=x; grep "/$P/" a.txt',
    'P=x; echo "/$P/y"',
    'P=x; export Q="/$P/y"',
    'cat "$TMPDIR/x.txt"',
    'wc --files0-from="$TMPDIR/x.txt"',
  ])("runs without a question when it stays inside, or is no path: %s", async (line) => {
    expect(await card(line)).toBeUndefined();
    expect(await web(line)).toMatchObject({ approved: true });
  });
});
