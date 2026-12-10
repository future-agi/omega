/**
 * Line-mode chat hands the browser a consequential-call approver: `chatCommand` passes `browserConfirm` to the
 * chat tool runtime, and the approver it names is the line-mode prompt's confirmation.
 * The real `chatCommand` runs with a recording wrapper around the real tool runtime; nothing is rebuilt here, so
 * the test fails if the wiring at the `createChatToolRuntime` call is dropped.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand, type ChatConfirmRequest } from "./chat-command.js";
import { manualChatInput } from "./chat/control-input.test-helper.js";

const runtime = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("./chat/tool-runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat/tool-runtime.js")>();
  return {
    ...actual,
    createChatToolRuntime: (input: Parameters<typeof actual.createChatToolRuntime>[0]) => {
      runtime.options.push(input as unknown as Record<string, unknown>);
      return actual.createChatToolRuntime(input);
    }
  };
});

const roots: string[] = [];
afterEach(() => {
  runtime.options = [];
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("line-mode chat: the browser's consequential-call approver", () => {
  it("passes browserConfirm to the tool runtime, and it names an approver once the prompt exists", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-line-browser-confirm-"));
    roots.push(root);
    const provider: ModelProvider = { id: "fixture-browser-confirm", supports: ["text"], generate: async () => ({ content: "ok" }) };
    const output: string[] = [];
    const input = manualChatInput();
    const chat = chatCommand(["--model", provider.id, "--session", "browser-confirm"], {
      stdout: { write: (text: string) => (output.push(text), true) },
      stdin: input.stdin,
      isTty: true, color: false, workspace: root,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(root, "home"),
        OMEGA_HOME: path.join(root, "omega"), OMEGA_BRAIN_DIR: path.join(root, "brain"), OMEGA_NO_UPDATE_CHECK: "1"
      },
      memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(), provider
    });
    try {
      await input.waitForRead(); // The chat and its confirmation transport are live.
      expect(runtime.options).toHaveLength(1);
      const browserConfirm = runtime.options[0]!["browserConfirm"] as (() => ((request: ChatConfirmRequest) => Promise<boolean>) | undefined) | undefined;
      expect(typeof browserConfirm, "chatCommand passes browserConfirm to createChatToolRuntime").toBe("function");
      const channel = browserConfirm!();
      expect(typeof channel, "browserConfirm names an approver once the prompt exists").toBe("function");
      const request: ChatConfirmRequest = { command: "browser_click on http://127.0.0.1: submit control", risk: "high", factor: "browser_consequential", grants: [] };
      for (const [choice, expected] of [["o", true], ["d", false]] as const) {
        const start = output.length;
        const decision = channel!(request);
        await vi.waitFor(() => {
          const card = output.slice(start).join("");
          expect(card).toContain(request.command);
          expect(card).toContain("Choice: [o] once / [d] deny (default: deny)");
        });
        await input.submit(choice);
        await expect(decision).resolves.toBe(expected);
      }
      await input.submit("/exit");
    } finally {
      input.close();
      expect(await chat).toBe(0);
    }
  }, 120_000);
});
