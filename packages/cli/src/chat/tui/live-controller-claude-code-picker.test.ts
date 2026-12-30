/**
 * `--backend claude-code` is a documented backend name, so `/model` lists Claude Code even when the `claude`
 * binary is missing: the row says it is not installed, and picking it says how to install it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import type { ChatTuiController, TuiEventHandlers, TuiModelOption } from "./types.js";
import { createLiveTuiController } from "./live-controller.js";
import { resolveTypedModelTarget } from "./model-query.js";

class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.delta", content: "ok" };
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const started: { controller: ChatTuiController; root: string }[] = [];

afterEach(async () => {
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

describe("/model with no `claude` installed", () => {
  it("lists Claude Code as not installed, and picking it says to install Claude Code", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-tui-claude-code-picker-"));
    const workspaceRoot = path.join(root, "ws");
    const emptyBin = path.join(root, "bin");
    await import("node:fs/promises").then((fs) =>
      Promise.all([fs.mkdir(workspaceRoot), fs.mkdir(emptyBin)]),
    );
    let options: readonly TuiModelOption[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: () => {},
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: () => {},
      onApproval: () => {},
      onModelOptions: (next) => {
        options = next;
      },
      onSocietyTree: () => {},
      onExit: () => {},
    };
    const controller = createLiveTuiController({
      io: {
        provider: new ReplyProvider(),
        memory: new InMemoryMemoryStore(),
        workspace: workspaceRoot,
        // A PATH with no `claude` on it, and never the developer's real ~/.omega.
        env: { ...process.env, PATH: emptyBin, OMEGA_HOME: path.join(root, "omega-home") },
      },
      args: ["--model", "gemini-3.5-flash", "--no-society-auto"],
      workspaceRoot,
    });
    started.push({ controller, root });
    await controller.start(handlers);
    await vi.waitFor(() => expect(options.length).toBeGreaterThan(0), { timeout: 30_000 });

    const row = options.find((option) => option.vendor === "claude-code");
    expect(row?.serverStatus).toMatch(/not installed: install Claude Code/u);
    expect(resolveTypedModelTarget("claude-code", options)).toEqual({
      kind: "switch",
      vendor: "claude-code",
    });

    const switched = await controller.switchModel!("claude-code");
    expect(switched.ok).toBe(false);
    if (!switched.ok) expect(switched.reason).toMatch(/install Claude Code/u);
  }, 90_000);
});
