import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY } from "../../../spend-budget.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../../../types.js";
import { canonicalApprovalJson } from "../approval-action.js";
import type { ManagedTaskExecutionContext, TaskStepStart } from "../types.js";
import { ManagedToolActivityTracker, managedToolCommand } from "./activity.js";

describe("managed agent-loop tool activity", () => {
  it("builds canonical bounded summaries without payloads, private input, URL secrets, or call ids", () => {
    const secret = `sk-${"s".repeat(32)}`;
    const first: JsonObject = {
      path: "reports/final.md",
      content: "the complete file body must never enter activity",
      apiKey: secret,
      refreshToken: "opaque-refresh-credential",
      callId: "runtime-only",
      nested: { note: `token in prose ${secret}`, password: "hunter2" },
      url: `https://user:pass@example.test/releases/alpha?token=${secret}#private`
    };
    const reordered: JsonObject = {
      url: first.url!,
      nested: first.nested!,
      callId: first.callId!,
      apiKey: first.apiKey!,
      refreshToken: first.refreshToken!,
      content: first.content!,
      path: first.path!
    };

    const command = managedToolCommand("file_write", first);
    expect(managedToolCommand("file_write", reordered)).toEqual(command);
    expect(command[0]).toBe("file_write");
    expect(command[1].length).toBeLessThanOrEqual(400);
    expect(command[1]).toContain('"path":"reports/final.md"');
    expect(command[1]).toContain('"content":"[redacted]"');
    expect(command[1]).toContain("https://example.test/releases/alpha?[redacted]#[redacted]");
    expect(command[1]).not.toContain("complete file body");
    expect(command[1]).not.toContain(secret);
    expect(command[1]).not.toContain("opaque-refresh-credential");
    expect(command[1]).not.toContain("hunter2");
    expect(command[1]).not.toContain("runtime-only");

    const browser = managedToolCommand("browser_fill_form", {
      fields: [{ selector: "#email", type: "text", value: "person@example.test" }],
      submit: { selector: "button[type=submit]" }
    });
    expect(browser[1]).toContain('"selector":"#email"');
    expect(browser[1]).toContain('"value":"[redacted]"');
    expect(browser[1]).not.toContain("person@example.test");
  });

  it("keeps a canonical path-bearing prefix and hash-bounds long safe metadata", () => {
    const command = managedToolCommand("web_search", {
      query: "x".repeat(1_000),
      path: "reports/final.md"
    });

    expect(command[1]).toHaveLength(396);
    expect(command[1]).toMatch(/^\{"path":"reports\/final\.md","query":"x+/);
    expect(command[1]).toMatch(/\.\.\.\[sha256:[a-f0-9]{64}\]$/);
  });

  it("keeps the short values of a long call whole, in front of the long ones", () => {
    const message = `Dear Alder Books, ${"your invoice is open. ".repeat(40)}`;
    const args = { attachments: ["a.pdf", "b.pdf"], message, subject: "Invoice", to: "Alder Books" };
    const command = managedToolCommand("send_message", args);
    expect(command[1]).toMatch(/^\{"to":"Alder Books","subject":"Invoice","attachments":\["a\.pdf","b\.pdf"\],"message":"Dear Alder Books, your invoice is open\. /);
    expect(command[1]).toHaveLength(396);
    // The same call in another order is the same text, and the hash is that of the whole canonical JSON, as before.
    expect(managedToolCommand("send_message", { to: args.to, subject: args.subject, message, attachments: args.attachments })).toEqual(command);
    expect(managedToolCommand("send_message", { ...args, to: "Birch Cafe" })[1]).not.toBe(command[1]);
    expect(command[1].endsWith(`...[sha256:${createHash("sha256").update(canonicalApprovalJson(args)).digest("hex")}]`)).toBe(true);
    // Members of one length stay in the order of their names, and a short call is written as it always was.
    expect(managedToolCommand("x", { b: "1", a: "2", text: "y".repeat(500) })[1]).toMatch(/^\{"a":"2","b":"1","text":"yy/);
    expect(managedToolCommand("send_message", { to: "Alder Books", message: "Hello" })[1]).toBe('{"message":"Hello","to":"Alder Books"}');
  });

  it("durably begins before entering a long-running physical tool body", async () => {
    const starts: TaskStepStart[] = [];
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const toolEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const ctx = {
      task: { id: "task-activity" },
      beginStep: async (step: { command: string; args?: readonly string[] }, index: number) => {
        order.push("begin");
        starts.push({ index, command: [step.command, ...(step.args ?? [])] });
      }
    } as unknown as ManagedTaskExecutionContext;
    const tool: ToolDefinition = {
      name: "terminal_exec",
      description: "Long-running test command.",
      inputSchema: { type: "object" },
      execute: async () => {
        order.push("execute");
        entered();
        await gate;
        order.push("complete");
        return { ok: true };
      }
    };
    const tracker = new ManagedToolActivityTracker(ctx, 3);
    tracker.reserveTurn("task-activity", [
      { id: "call-denied", name: "missing_tool", arguments: {} },
      { id: "call-terminal", name: "terminal_exec", arguments: { command: "pnpm test" } }
    ]);
    const wrapped = tracker.wrap(tool);
    const running = wrapped.execute(
      { command: "pnpm test", stdin: "private input", callId: "call-terminal" },
      { sessionId: "task-activity" } as ToolExecutionContext
    );

    await toolEntered;
    expect(order).toEqual(["begin", "execute"]);
    expect(starts).toEqual([{
      index: 4,
      command: ["terminal_exec", '{"command":"pnpm test","stdin":"[redacted]"}']
    }]);

    release();
    await running;
    expect(order).toEqual(["begin", "execute", "complete"]);
  });

  it("suppresses a root turn whose provider-bearing tool can commit nested evidence first", async () => {
    const starts: TaskStepStart[] = [];
    const ctx = {
      task: { id: "task-society" },
      beginStep: async (step: { command: string; args?: readonly string[] }, index: number) => {
        starts.push({ index, command: [step.command, ...(step.args ?? [])] });
      }
    } as unknown as ManagedTaskExecutionContext;
    const tracker = new ManagedToolActivityTracker(ctx, 0);
    const read = tracker.wrap({
      name: "file_read",
      description: "Read before delegating.",
      inputSchema: { type: "object" },
      annotations: { readOnly: true },
      execute: async () => ({ ok: true })
    });
    const delegate = tracker.wrap({
      name: "delegate_to_society",
      description: "Run nested members.",
      inputSchema: { type: "object" },
      annotations: { metadata: { [OMEGA_NESTED_MODEL_PROVIDER_METADATA_KEY]: true } },
      execute: async () => ({ ok: true })
    });
    tracker.reserveTurn("task-society", [
      { id: "call-read", name: read.name, arguments: {} },
      { id: "call-delegate", name: delegate.name, arguments: {} }
    ]);

    const runtimeContext = { sessionId: "task-society" } as ToolExecutionContext;
    await read.execute({ callId: "call-read" }, runtimeContext);
    await delegate.execute({ callId: "call-delegate" }, runtimeContext);

    expect(starts).toEqual([]);
  });
});
