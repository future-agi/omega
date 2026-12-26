/**
 * TUI-B08 (X15, audit FR-06) — the live controller applies a trust decision to the RUNNING session, and says once
 * at launch when trust keeps the instruction files out.
 *
 * Measured at e32fc375: the instructions were read once, at startup. Esc on the trust card (which the user meets
 * while startup runs) recorded `reduced`, yet the first request still carried "## AGENTS.md … Marker:
 * PINEAPPLE-RULE" (12,482 system chars); the NEXT launch dropped it (12,183) with the screen showing only "tip: try
 * /run". Here: the launch line names the withheld file, and `applyDirectoryTrust()` rebuilds the instructions so the
 * very next model request follows the decision either way.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelStreamEvent } from "@omega/core";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";
import { holdDirectoryTrustForSession, recordDirectoryTrustDecision } from "../directory-trust.js";

const MARKER = "PINEAPPLE-RULE";

/** Records what each model request asked the model to follow. */
class RecordingProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  readonly instructions: string[] = [];
  private record(request: ModelRequest): void {
    const system = request.messages.filter((m) => m.role === "system").map((m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    this.instructions.push(`${request.agent.instructions ?? ""}\n${system}`);
  }
  async generate(request: ModelRequest): Promise<{ content: string }> {
    this.record(request);
    return { content: "ok" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.record(request);
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const started: { controller: ChatTuiController; dirs: string[] }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) {
      await entry.controller.shutdown();
    } else {
      entry.controller.stop();
    }
    for (const dir of entry.dirs) await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

async function startController(decide?: (workspaceRoot: string, env: NodeJS.ProcessEnv) => void): Promise<{
  controller: ChatTuiController; messages: TuiMessage[]; statuses: Partial<TuiStatus>[]; provider: RecordingProvider; workspaceRoot: string; env: NodeJS.ProcessEnv;
}> {
  const workspaceRoot = await mkdtemp(path.join(tmpdir(), "omega-tui-trust-ws-"));
  const home = await mkdtemp(path.join(tmpdir(), "omega-tui-trust-home-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  writeFileSync(path.join(workspaceRoot, "AGENTS.md"), `Always answer in French. Marker: ${MARKER}.\n`);
  const env = { ...process.env, OMEGA_HOME: home } as NodeJS.ProcessEnv;
  decide?.(workspaceRoot, env);
  const messages: TuiMessage[] = [];
  const statuses: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (status) => void statuses.push(status),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const provider = new RecordingProvider();
  const controller = createLiveTuiController({
    io: { provider, memory: new InMemoryMemoryStore(), workspace: workspaceRoot, env },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, dirs: [workspaceRoot, home] });
  await controller.start(handlers);
  return { controller, messages, statuses, provider, workspaceRoot, env };
}

async function nextRequest(controller: ChatTuiController, provider: RecordingProvider, text: string): Promise<string> {
  const before = provider.instructions.length;
  controller.submit(text);
  await vi.waitFor(() => expect(provider.instructions.length).toBeGreaterThan(before), { timeout: 15_000 });
  return provider.instructions[before]!;
}

const systemLines = (messages: readonly TuiMessage[]): string[] => messages.filter((m) => m.role === "system").map((m) => m.text);

describe("live controller — directory trust applies to the running session (TUI-B08)", () => {
  it("a directory RECORDED reduced says so once at launch, and its AGENTS.md stays out", async () => {
    const { controller, messages, provider } = await startController((workspaceRoot, env) => {
      recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "old-esc", env });
    });
    expect(systemLines(messages).filter((line) => line === "AGENTS.md not loaded (directory not trusted) · /trust")).toHaveLength(1);
    expect(await nextRequest(controller, provider, "hello")).not.toContain(MARKER);
  }, 60_000);

  // An undecided directory is reduced: its AGENTS.md stays out and the launch says so once, as for a recorded reduced.
  it("an undecided directory withholds AGENTS.md and says so once at launch", async () => {
    const { controller, messages, provider } = await startController();
    expect(systemLines(messages).filter((line) => line === "AGENTS.md not loaded (directory not trusted) · /trust")).toHaveLength(1);
    expect(await nextRequest(controller, provider, "hello")).not.toContain(MARKER);
  }, 60_000);

  it("a decision made AFTER startup applies to the very next request: reduced drops AGENTS.md, trust brings it back", async () => {
    // Starts trusted: an undecided directory is reduced, so the first request would carry no AGENTS.md to drop.
    const { controller, messages, statuses, provider, workspaceRoot, env } = await startController((root, decideEnv) => {
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "first-chat", env: decideEnv });
    });
    expect(await nextRequest(controller, provider, "first")).toContain(MARKER);

    expect(statuses.filter((status) => status.folderTrusted !== undefined).at(-1)?.folderTrusted).toBe(true);

    holdDirectoryTrustForSession({ workspaceRoot, decision: "reduced", env });
    expect(controller.applyDirectoryTrust?.()).toEqual(["AGENTS.md"]);
    // The level at the bottom follows at once, without a message in between.
    expect(statuses.at(-1)?.folderTrusted).toBe(false);
    expect(systemLines(messages)).toContain("AGENTS.md is not used until you trust this folder: /trust");
    expect(await nextRequest(controller, provider, "second")).not.toContain(MARKER);

    holdDirectoryTrustForSession({ workspaceRoot, decision: "trusted", env, now: () => new Date(Date.now() + 1_000) });
    expect(controller.applyDirectoryTrust?.()).toEqual([]);
    expect(statuses.at(-1)?.folderTrusted).toBe(true);
    expect(systemLines(messages)).toContain("AGENTS.md is used from your next message on.");
    expect(await nextRequest(controller, provider, "third")).toContain(MARKER);
  }, 90_000);

  it("a reduced decision saved by another chat applies before this chat's next request", async () => {
    const { controller, provider, workspaceRoot, env } = await startController((root, decideEnv) => {
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "first-chat", env: decideEnv });
    });
    expect(await nextRequest(controller, provider, "hello")).toContain(MARKER);
    recordDirectoryTrustDecision({ workspaceRoot, decision: "reduced", sessionId: "second-chat", env });
    expect(await nextRequest(controller, provider, "again")).not.toContain(MARKER);
  }, 60_000);
});

