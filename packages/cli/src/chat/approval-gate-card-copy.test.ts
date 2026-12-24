import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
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
    const { asked, approve } = gate();
    await approve(call("file_delete", { path: "d", recursive: true }));
    expect(asked[0]).toMatchObject({
      command: "delete d and everything under it",
      factor: "file_delete_recursive",
      grants: [],
    });
    expect(describeApprovalFactor("file_delete_recursive")).toMatch(
      /directory and every file under it/,
    );
    expect(approvalEnterDefault({ ...asked[0]!, risk: "high", fromLocalGate: true })).toBe("deny");
  });

  it("keeps the plain card for a non-recursive delete", async () => {
    const { asked, approve } = gate();
    await approve(call("file_delete", { path: "note.txt" }));
    expect(asked[0]).toMatchObject({ command: "delete note.txt", factor: "file_delete" });
  });
});

describe("~ paths", () => {
  it.each([
    ["file_write", { path: "~/probe.txt", content: "x" }],
    ["edit_file", { path: "~/probe.txt", old_string: "a", new_string: "b" }],
    ["file_delete", { path: "~" }],
    ["file_move", { from: "a.txt", to: "~/a.txt" }],
  ] as const)(
    "%s is refused before any card, with the reason the sandbox gives",
    async (tool, args) => {
      const { ws, asked, approve } = gate();
      const decision = await approve(call(tool, args));
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/"~" is not expanded/);
      // Nobody declined it: kept out of the declined-write ledger like a plan-mode refusal.
      expect(decision.metadata).toMatchObject({ posture: "sandbox-path" });
      expect(asked).toHaveLength(0);
      expect(existsSync(path.join(ws, "~"))).toBe(false);
    },
  );
});

describe("web_fetch targets the fetcher always refuses", () => {
  it.each([
    "http://127.0.0.1:18931/health",
    "http://169.254.169.254/latest/meta-data/",
    "file:///etc/hosts",
    "http://localhost:3000/",
    "http://[::1]/",
  ])("%s is refused without a card", async (url) => {
    const { asked, approve } = gate();
    const decision = await approve(call("web_fetch", { url }, webFetchAnnotations));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain(url);
    expect(decision.reason).toMatch(
      /Refusing a non-public web destination|requires an absolute http\(s\) URL/,
    );
    expect(asked).toHaveLength(0);
  });

  it("still asks for a public host", async () => {
    const { asked, approve } = gate();
    await approve(call("web_fetch", { url: "https://example.com/" }, webFetchAnnotations));
    expect(asked).toHaveLength(1);
  });

  it("still asks when an injected fetch owns the destination policy", async () => {
    const { asked, approve } = gate({ fetch: (async () => new Response("")) as typeof fetch });
    await approve(call("web_fetch", { url: "http://127.0.0.1:18931/health" }, webFetchAnnotations));
    expect(asked).toHaveLength(1);
  });

  it("still asks for a batch with at least one public target", async () => {
    const { asked, approve } = gate();
    await approve(
      call(
        "web_fetch_many",
        { requests: [{ url: "http://127.0.0.1/" }, { url: "https://example.com/" }] },
        webFetchAnnotations,
      ),
    );
    expect(asked).toHaveLength(1);
  });
});
