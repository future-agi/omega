/**
 * GATE-CMP-019 round 4 — the FOURTH assembly that builds a chat approval gate.
 *
 * Round 3 wired `trustAllowsAutoApprovals` through the three `makeChatApproveTool` assemblies
 * (line mode, background lanes, the TUI). `omega web` builds a FOURTH gate — its own hand-rolled
 * handler in web-command.ts — over the SAME local workspace, and reads no trust posture at all.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent, ToolCall } from "@omega/core";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";
import { recordDirectoryTrustDecision, type DirectoryTrustDecision } from "./chat/directory-trust.js";

const cleanup: (() => void)[] = [];
let handle: WebChatServerHandle | undefined;

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  for (const undo of cleanup.splice(0)) undo();
});

function hermeticOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-web-trust-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) delete process.env.OMEGA_HOME;
    else process.env.OMEGA_HOME = prior;
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function tempWorkspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-web-trust-ws-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function decide(workspaceRoot: string, decision: DirectoryTrustDecision): void {
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "ceremony", env: process.env });
}

/** One scripted tool call on the first model call, then a plain reply. Answers the skeptic honestly. */
class ScriptedToolProvider implements ModelProvider {
  readonly id = "web-trust-fixture";
  readonly supports = ["text"] as const;
  constructor(private readonly toolCalls: readonly ToolCall[]) {}
  private isVerifier(request: ModelRequest): boolean {
    const last = [...request.messages].reverse().find((m) => m.role === "user");
    const text = typeof last?.content === "string"
      ? last.content
      : (last?.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");
    return text.includes("VERDICT:");
  }
  private isFirstTurn(request: ModelRequest): boolean {
    return !request.messages.some((message) => message.role === "assistant");
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (this.isVerifier(request)) return { content: "VERDICT: CORRECT" };
    return this.isFirstTurn(request) ? { content: "", toolCalls: [...this.toolCalls] } : { content: "done" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.isVerifier(request)) {
      yield { kind: "model.stream.completed", response: { content: "VERDICT: CORRECT" } };
      return;
    }
    if (this.isFirstTurn(request)) {
      for (const call of this.toolCalls) yield { kind: "model.stream.tool_call", toolCall: call };
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [...this.toolCalls] } };
      return;
    }
    yield { kind: "model.stream.completed", response: { content: "done" } };
  }
}

async function runOneTurn(workspace: string, toolCalls: readonly ToolCall[]): Promise<void> {
  handle = await createWebChatServer({
    provider: new ScriptedToolProvider(toolCalls),
    workspace,
    env: process.env
  });
  const resp = await fetch(`${handle.url}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: handle.cookie },
    body: JSON.stringify({ message: "do it", sessionId: "trust-probe" })
  });
  expect(resp.status).toBe(200);
}

describe("GATE-CMP-019 — `omega web` is a fourth approval assembly over the same workspace", () => {
  it("a REDUCED directory withholds the web surface's shell auto-approval", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    const probe = path.join(workspace, "probe.txt");
    writeFileSync(probe, "x");
    chmodSync(probe, 0o600);
    decide(workspace, "reduced");

    await runOneTurn(workspace, [
      { id: "web-shell-1", name: "shell" as ToolCall["name"], arguments: { command: "chmod 777 probe.txt" } }
    ]);

    const mode = statSync(probe).mode & 0o777;
    expect(mode).toBe(0o600);
  }, 60_000);

  it("a REDUCED directory withholds the web surface's LOW-risk terminal_exec auto-approval", async () => {
    // `chmod 777` proves nothing here: the classifier already rates it high and the shipped handler
    // refused it. A command the classifier rates LOW is the one the posture has to withhold.
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    decide(workspace, "reduced");

    await runOneTurn(workspace, [
      { id: "web-exec-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "touch", args: ["made-by-exec.txt"] } }
    ]);

    expect(existsSync(path.join(workspace, "made-by-exec.txt"))).toBe(false);
  }, 60_000);

  it("a REDUCED directory withholds the web surface's file_delete auto-approval", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    const probe = path.join(workspace, "doomed.txt");
    writeFileSync(probe, "x");
    decide(workspace, "reduced");

    await runOneTurn(workspace, [
      { id: "web-del-1", name: "file_delete" as ToolCall["name"], arguments: { path: "doomed.txt" } }
    ]);

    expect(statSync(probe).isFile()).toBe(true);
  }, 60_000);

  it("an UNDECIDED directory is reduced: a low-risk command is refused unattended, as in a reduced one", async () => {
    // A directory with no decision gets no relaxation: the trust card (or --trust-directory trusted) is how a user
    // opts in, and this surface has nobody to ask.
    hermeticOmegaHome();
    const workspace = tempWorkspace();

    await runOneTurn(workspace, [
      { id: "web-shell-2", name: "shell" as ToolCall["name"], arguments: { command: "touch undecided.txt" } }
    ]);

    expect(existsSync(path.join(workspace, "undecided.txt"))).toBe(false);
  }, 60_000);

  it("control: a TRUSTED directory keeps the web behavior (a low-risk command runs unattended)", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    decide(workspace, "trusted");

    await runOneTurn(workspace, [
      { id: "web-shell-3", name: "shell" as ToolCall["name"], arguments: { command: "touch trusted.txt" } }
    ]);

    expect(existsSync(path.join(workspace, "trusted.txt"))).toBe(true);
  }, 60_000);
  it("a REDUCED directory still permits a READ-ONLY tool (reads are not what trust withholds)", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    writeFileSync(path.join(workspace, "readable.txt"), "hello from the workspace");
    decide(workspace, "reduced");

    handle = await createWebChatServer({
      provider: new ScriptedToolProvider([
        { id: "web-read-1", name: "file_read" as ToolCall["name"], arguments: { path: "readable.txt" } }
      ]),
      workspace,
      env: process.env
    });
    const resp = await fetch(`${handle.url}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: handle.cookie },
      body: JSON.stringify({ message: "read it", sessionId: "trust-probe" })
    });
    expect(resp.status).toBe(200);
    const traces = (await (await fetch(`${handle.url}/api/traces`, { headers: { cookie: handle.cookie } })).json()) as { traces: unknown[] };
    expect(traces.traces.length).toBeGreaterThan(0);
  }, 60_000);

  it("a TRUSTED directory is unchanged: the low-risk command still runs", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    decide(workspace, "trusted");

    await runOneTurn(workspace, [
      { id: "web-shell-3", name: "shell" as ToolCall["name"], arguments: { command: "touch trusted.txt" } }
    ]);

    expect(existsSync(path.join(workspace, "trusted.txt"))).toBe(true);
  }, 60_000);

  it("the risk classification applies to the SHELL spelling too, not only to terminal_exec", async () => {
    // The shipped handler risk-classified the literal name `terminal_exec` and blanket-approved
    // everything else, so the identical high-risk command line spelled `shell` walked past it — in a
    // TRUSTED directory, where the trust posture has nothing to say.
    hermeticOmegaHome();
    const workspace = tempWorkspace();
    const probe = path.join(workspace, "probe.txt");
    writeFileSync(probe, "x");
    chmodSync(probe, 0o600);
    decide(workspace, "trusted");

    await runOneTurn(workspace, [
      { id: "web-shell-4", name: "shell" as ToolCall["name"], arguments: { command: "chmod 777 probe.txt" } }
    ]);

    expect(statSync(probe).mode & 0o777).toBe(0o600);
  }, 60_000);
});
