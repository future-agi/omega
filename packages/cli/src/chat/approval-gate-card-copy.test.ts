import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { DELETE_CAN_BE_UNDONE, describeApprovalFactor } from "./approval-risk-gloss.js";
import { approvalEnterDefault } from "./tui/components/approval-default-tier.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-card-copy-"));
  dirs.push(dir);
  return dir;
}

function call(
  toolName: string,
  args: ToolApprovalRequest["arguments"],
  annotations?: ToolApprovalRequest["annotations"],
): ToolApprovalRequest {
  return asBuiltInCall({
    id: `approval-${toolName}`,
    toolName: toolName as ToolApprovalRequest["toolName"],
    callId: `call-${toolName}`,
    arguments: args,
    reason: "test approval",
    ...(annotations !== undefined ? { annotations } : {}),
  });
}

const webFetchAnnotations = {
  readOnly: true,
  openWorld: true,
  provenance: { kind: "local", source: "builtin" },
} as const;

function gate(io: Partial<ChatCommandIo> = {}) {
  const ws = workspace();
  const asked: ChatConfirmRequest[] = [];
  const approve = makeChatApproveTool(
    {
      workspace: ws,
      env: {},
      confirm: async (request) => {
        asked.push(request);
        return true;
      },
      ...io,
    },
    true,
    new LocalSandbox(chatSandboxPolicy(ws, { confineShell: "off" })),
    false,
    () => [],
    undefined,
    undefined,
    () => "default",
    undefined,
    () => true,
  );
  return { ws, asked, approve };
}

describe("file_delete card", () => {
  it("says a recursive delete removes everything under the path", async () => {
    const { ws, asked, approve } = gate();
    mkdirSync(path.join(ws, "d"));
    writeFileSync(path.join(ws, "d", "a.txt"), "a");
    await approve(call("file_delete", { path: "d", recursive: true }));
    expect(asked[0]).toMatchObject({
      command: "delete d and everything under it",
      factor: "file_delete_recursive",
      grants: [],
    });
    expect(describeApprovalFactor("file_delete_recursive")).toMatch(
      /folder and every file under it/,
    );
    expect(approvalEnterDefault({ ...asked[0]!, risk: "high", fromLocalGate: true })).toBe("deny");
  });

  it("asks about a recursive delete of a plain file as about a file, which /undo can bring back", async () => {
    const ws = workspace();
    const asked: ChatConfirmRequest[] = [];
    writeFileSync(path.join(ws, "note.txt"), "n");
    const approve = makeChatApproveTool(
      { workspace: ws, env: {}, confirm: async (request) => (asked.push(request), true) },
      true,
      new LocalSandbox(chatSandboxPolicy(ws, { confineShell: "off" })),
      false,
      () => [],
      () => true,
    );
    await approve(call("file_delete", { path: "note.txt", recursive: true }));
    expect(asked[0]).toMatchObject({
      command: "delete note.txt",
      factor: "file_delete",
      detail: DELETE_CAN_BE_UNDONE,
    });
    expect(describeApprovalFactor(asked[0]!.factor!)).not.toMatch(/irreversible|folder/u);
  });

  it("keeps the recursive card where it cannot see what the path is", async () => {
    const ws = workspace();
    const asked: ChatConfirmRequest[] = [];
    mkdirSync(path.join(ws, "d"));
    const sandbox = new LocalSandbox(chatSandboxPolicy(ws, { confineShell: "off" }));
    // The look at the folder takes too long.
    Object.defineProperty(sandbox, "listEntriesBounded", {
      value: () => Promise.reject(new Error("deadline")),
    });
    const approve = makeChatApproveTool(
      { workspace: ws, env: {}, confirm: async (request) => (asked.push(request), true) },
      true,
      sandbox,
      false,
      () => [],
    );
    await approve(call("file_delete", { path: "d", recursive: true }));
    expect(asked[0]).toMatchObject({
      command: "delete d and everything under it",
      factor: "file_delete_recursive",
    });
  });

  it("keeps the plain card for a non-recursive delete", async () => {
    const { ws, asked, approve } = gate();
    writeFileSync(path.join(ws, "note.txt"), "n");
    await approve(call("file_delete", { path: "note.txt" }));
    expect(asked[0]).toMatchObject({ command: "delete note.txt", factor: "file_delete" });
  });
});

describe("web_fetch targets the fetcher always refuses", () => {
  it.each(["file:///etc/hosts", "ftp://example.com/a"])(
    "%s is refused without a card",
    async (url) => {
      const { asked, approve } = gate();
      const decision = await approve(call("web_fetch", { url }, webFetchAnnotations));
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain(url);
      expect(decision.reason).toMatch(/requires an absolute http\(s\) URL/);
      expect(asked).toHaveLength(0);
    },
  );

  it.each(["https://example.com/", "http://127.0.0.1:18931/health", "http://localhost:3000/"])(
    "still asks for %s",
    async (url) => {
      const { asked, approve } = gate();
      await approve(call("web_fetch", { url }, webFetchAnnotations));
      expect(asked).toHaveLength(1);
    },
  );

  it("still asks when an injected fetch owns the destination policy", async () => {
    const { asked, approve } = gate({ fetch: (async () => new Response("")) as typeof fetch });
    await approve(call("web_fetch", { url: "ftp://example.com/a" }, webFetchAnnotations));
    expect(asked).toHaveLength(1);
  });

  it("still asks for a batch with at least one http(s) target", async () => {
    const { asked, approve } = gate();
    await approve(
      call(
        "web_fetch_many",
        { requests: [{ url: "file:///etc/hosts" }, { url: "https://example.com/" }] },
        webFetchAnnotations,
      ),
    );
    expect(asked).toHaveLength(1);
  });
});
