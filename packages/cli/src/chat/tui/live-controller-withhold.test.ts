import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ToolCall } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { describe, expect, it, vi } from "vitest";
import * as memoryNotice from "../memory-masked-notice.js";
import { createLiveTuiController } from "./live-controller.js";
import type { TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";

const headline = "Message failed: provider recovery failed after completed tool results.";
const count = "Completed tool result preserved in the turn receipt: 1.";
const action = "Fix: ask Omega to continue from the visible tool results, or resend after the provider connection is stable.";
const secretWords = ["correct", "horse", "battery", "staple", "two", "words", "here"];

// Follow ToolThenProviderFailureProvider in live-controller.test.ts: settle one real tool,
// throw a non-replayable transport failure, then fail the tools-off recovery pass.
describe("live TUI provider-recovery credential withholding", () => {
  it.each([
    { label: "multiword password", error: () => new Error("password=correct horse battery staple"), detail: "[redacted]" },
    { label: "multiword JSON token", error: () => new Error('{"token":"two words here"}'), detail: "[redacted]" },
    { label: "credential-bearing nested cause", error: () => new Error("connection closed", { cause: new Error("password=correct horse battery staple") }), detail: "[redacted]" },
    { label: "credential-bearing diagnostic code", error: () => Object.assign(new Error("connection closed"), { code: "password=correct horse battery staple" }), detail: "[redacted]" },
    { label: "benign error verbatim", error: () => new Error("response stream disconnected during fixture recovery"), detail: "response stream disconnected during fixture recovery" },
    { label: "home-path-only rewrite", error: () => new Error("cannot open /Users/fixture/work/file.txt"), detail: "cannot open ~/work/file.txt" },
    { label: "home-path deduplication", error: () => new Error("open /Users/fixture/work", { cause: new Error("open /home/another/work") }), detail: "open ~/work" },
    { label: "existing marker is not a new credential", error: () => new Error("[redacted]", { cause: new Error("connection closed") }), detail: "[redacted]; caused by: connection closed" },
  ])("$label: protects the visible notice and actual RunOutput", async ({ error, detail }) => {
    const workspace = await mkdtemp(path.join(tmpdir(), "omega-recovery-withhold-"));
    execFileSync("git", ["-C", workspace, "init", "--quiet"]);
    await writeFile(path.join(workspace, "recovery-fixture.txt"), "inspected-before-failure");
    const env = { HOME: workspace, OMEGA_HOME: path.join(workspace, ".omega"), OMEGA_BRAIN_DIR: path.join(workspace, "brain") };
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    let recoveryCalls = 0;
    const provider = functionModel({
      id: "fixture", stream: true,
      respond(request) {
        if (["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"].includes(request.agent.id)) {
          return 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';
        }
        const serialized = JSON.stringify(request);
        if (serialized.includes("previous pass ran tools and then the provider failed before a written answer")) {
          recoveryCalls += 1;
          return error();
        }
        if (serialized.includes("withhold-tool-1")) {
          return Object.assign(new Error("response stream disconnected"), {
            name: "CodexTransportError", code: "CODEX_TRANSPORT_STREAM_DISCONNECTED",
            phase: "stream", replaySafe: false, retryable: false,
          });
        }
        return { toolCalls: [{
          id: "withhold-tool-1", name: "file_read" as ToolCall["name"],
          arguments: { path: "recovery-fixture.txt" },
        }] };
      },
    });
    // Passive observation only: the real accounting function still receives and returns the
    // controller's constructed RunOutput; neither the recovery path nor its output is mocked.
    const outputs = vi.spyOn(memoryNotice, "withMaskedMemoryWrites");
    const messages: TuiMessage[] = [];
    const statuses: Partial<TuiStatus>[] = [];
    const tools: TuiTool[] = [];
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
      args: ["--model", "fixture", "--dangerously-allow-all-tools", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace,
    });
    const handlers: TuiEventHandlers = {
      onMessage: (message) => { messages.push(message); }, onStreamDelta: () => {}, onStreamEnd: () => {},
      onTool: (tool) => { tools.push(tool); }, onThinking: () => {},
      onStatus: (status) => { statuses.push(status); },
      onApproval: (request) => { controller.resolveApproval(request.id, "once"); },
      onModelOptions: () => {}, onExit: () => {},
    };
    try {
      await controller.start(handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("inspect with a tool, then answer after provider recovery");
      await vi.waitFor(() => {
        expect(statuses.some((status) => status.busy === false && status.settledTurn === true)).toBe(true);
      }, { timeout: 20_000 });
      expect(recoveryCalls).toBe(1);
      expect(tools.filter((tool) => tool.id === "withhold-tool-1" && tool.state === "ok"), JSON.stringify(tools)).toHaveLength(1);
      const notice = messages.find((message) => message.role === "system" && message.text.startsWith(headline));
      expect(notice).toBeDefined();
      const output = outputs.mock.calls.map(([run]) => run).find((run) => run.id.startsWith("provider-recovery-failed-"));
      expect(output, "the controller constructed and accounted for a recovery-failure RunOutput").toBeDefined();
      const expected = [headline, count, action, `details: ${detail}`].join("\n");
      expect.soft(notice?.text).toBe(expected);
      expect.soft(output?.content).toBe(expected);
      expect.soft(output?.messages.at(-1)).toEqual({ role: "assistant", content: expected });
      for (const word of secretWords) {
        expect.soft(notice?.text).not.toContain(word);
        expect.soft(JSON.stringify(output)).not.toContain(word);
      }
    } finally {
      try {
        await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
      } finally {
        outputs.mockRestore();
        vi.unstubAllEnvs();
        await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
      }
    }
  }, 30_000);
});
