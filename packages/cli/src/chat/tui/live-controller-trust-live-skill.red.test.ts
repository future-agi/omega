/**
 * The full-screen chat, a folder with no trust decision that holds a project skill. The grade (Agents step 3): after
 * `/trust` (remember on), `load_skill` in the same session read "tool 'load_skill' is not permitted for agent
 * 'omega-chat' (not in its runtime tool allowlist)" with the hint "Check the connection and configuration", and the
 * skill loaded only after quitting and reopening `omega chat`. The rule: a trust decision made in the session rebuilds
 * the runtime tool list, the skill index and the instruction files before the next model turn, so `load_skill` is
 * offered, takes the project skill's name and returns its text, in the same session. Scripted model; no network call.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus, TuiTool } from "./types.js";
import { adoptDirectoryTrustDecision, holdDirectoryTrustForSession } from "../directory-trust.js";

const PROJECT_NAME = "quokka-notes";
const CALL_ID = "load-quokka-live-1";
const SKEPTIC_AGENT_IDS = new Set(["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"]);
const SKEPTIC_RESPONSE: ModelResponse = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
};

/** Calls `load_skill` for the project skill on a message that asks for it; records each request's tools, prompt and tool message. */
class LoadingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly toolMessages: string[] = [];
  readonly requests: { tools: string[]; instructions: string }[] = [];
  private respond(request: ModelRequest): ModelResponse {
    if (SKEPTIC_AGENT_IDS.has(request.agent.id)) return SKEPTIC_RESPONSE;
    this.requests.push({ tools: (request.tools ?? []).map((tool) => tool.name), instructions: String(request.agent.instructions ?? "") });
    const answered = request.messages.find((message) => message.role === "tool" && message.toolCallId === CALL_ID);
    if (answered !== undefined) {
      this.toolMessages.push(typeof answered.content === "string" ? answered.content : JSON.stringify(answered.content));
      return { content: "done" };
    }
    const lastUser = [...request.messages].reverse().find((message) => message.role === "user");
    const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content ?? "");
    if (text.includes("load the quokka skill")) return { content: "", toolCalls: [{ id: CALL_ID, name: "load_skill", arguments: { name: PROJECT_NAME } }] };
    return { content: "ok" };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.respond(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.respond(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

const started: { controller: ChatTuiController; dirs: string[] }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    for (const dir of entry.dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("full-screen chat: /trust takes effect in the live session", () => {
  it("an undecided folder with a project skill: decide later at launch, then /trust with remember on, then load_skill returns the skill in the same session", async () => {
    const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-trust-live-ws-"));
    const home = await mkdtemp(path.join(tmpdir(), "omega-tui-trust-live-home-"));
    const claudeConfig = await mkdtemp(path.join(tmpdir(), "omega-tui-trust-live-claude-"));
    execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
    mkdirSync(path.join(workspaceRoot, ".claude", "skills", "quokka-folder"), { recursive: true });
    writeFileSync(path.join(workspaceRoot, ".claude", "skills", "quokka-folder", "SKILL.md"), `---\nname: ${PROJECT_NAME}\ndescription: Draft QUOKKA-DESC release notes.\n---\nQUOKKA-BODY: list user-visible changes.\n`);
    writeFileSync(path.join(workspaceRoot, "AGENTS.md"), "# Repo rules\nQUOKKA-AGENTS-MARKER\n");
    const env = { ...process.env, OMEGA_HOME: home, CLAUDE_CONFIG_DIR: claudeConfig } as NodeJS.ProcessEnv;
    delete env["OMEGA_TUI_SIM_HARD_ISOLATION"];
    delete env["OMEGA_TUI_SIM_ALLOWED_TOOLS"];
    const tools: TuiTool[] = [];
    const messages: TuiMessage[] = [];
    const status: Partial<TuiStatus>[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (message) => messages.push(message),
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: (tool) => tools.push(tool),
      onThinking: () => {},
      onStatus: (next) => status.push(next),
      onApproval: () => {},
      onModelOptions: () => {},
      onExit: () => {}
    };
    const provider = new LoadingProvider();
    const controller = createLiveTuiController({
      io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
      args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
      workspaceRoot
    });
    started.push({ controller, dirs: [workspaceRoot, home, claudeConfig] });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    // The launch card, dismissed: the session runs reduced, nothing saved.
    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    controller.applyDirectoryTrust?.();
    // `/trust`, "trust this directory" with remember on: saved with a receipt, then applied to the session.
    expect(adoptDirectoryTrustDecision({ workspaceRoot, decision: "trusted", sessionId: "tui", env }).recorded).toBe(true);
    controller.applyDirectoryTrust?.();
    controller.submit("x load the quokka skill and summarise it");
    await vi.waitFor(() => {
      expect(status.some((frame) => frame.busy === false && frame.settledTurn === true)).toBe(true);
    }, { timeout: 30_000 });

    const first = provider.requests[0]!;
    expect(first.tools).toContain("load_skill");
    expect(first.instructions).toContain(PROJECT_NAME);
    expect(first.instructions).toContain("QUOKKA-AGENTS-MARKER");
    const card = [...tools].reverse().find((tool) => tool.name === "load_skill" && tool.output !== undefined);
    expect(card?.output ?? "").not.toMatch(/not permitted|runtime tool allowlist|Check the connection|TUI-TOOL-001/);
    expect(provider.toolMessages).toHaveLength(1);
    expect(provider.toolMessages[0]).toContain("QUOKKA-BODY: list user-visible changes.");
    expect(provider.toolMessages[0]).not.toMatch(/not permitted|runtime tool allowlist|withheld/);
  }, 90_000);
});
