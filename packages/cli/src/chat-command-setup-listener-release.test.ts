import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOwnOmegaHome } from "./chat/own-omega-home.test-helper.js";

useOwnOmegaHome();

// Setup throws after chat takes SIGINT and SIGTERM over and before its loop starts.
vi.mock("./chat/memory-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./chat/memory-tools.js")>()),
  createChatMemoryTools: () => { throw new Error("memory tools refused by the test"); }
}));

// This file runs chat as the bin does, so it takes the process's signals over. Its own file: the mark is process-wide.
// The expectation below that chat installed its listeners keeps a failed import from passing unnoticed.
const binProcess = await import("./bin-process.js").catch(() => undefined);
const { chatCommand } = await import("./chat-command.js");

class OneLineProvider implements ModelProvider {
  readonly id = "fixture-setup";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    return { content: "done" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "done" } };
  }
}

const signals = ["SIGINT", "SIGTERM"] as const;

describe("chatCommand under the bin when setup throws after the signal takeover", () => {
  let workspace: string;
  const before = new Map(signals.map(signal => [signal, [] as Function[]]));
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-setup-release-"));
    for (const signal of signals) before.set(signal, process.listeners(signal));
  });
  afterEach(() => {
    // A listener chat leaves behind would end this test process on a later signal.
    for (const signal of signals) {
      for (const listener of process.listeners(signal)) if (!before.get(signal)!.includes(listener)) process.off(signal, listener);
    }
    vi.restoreAllMocks();
    rmSync(workspace, { recursive: true, force: true });
  });

  it("removes its SIGINT and SIGTERM listeners before the error reaches the caller", async () => {
    binProcess?.markBinOwnsProcess();
    const installed: string[] = [];
    const on = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, listener: (...args: unknown[]) => void) => {
      if ((event === "SIGINT" || event === "SIGTERM") && (listener.name === "onSigint" || listener.name === "onSigterm")) installed.push(event);
      return on(event, listener);
    }) as typeof process.on);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await expect(chatCommand(["--model", "fixture-setup", "--no-tui", "--no-learning", "--json", "hello"], {
      provider: new OneLineProvider(),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore()
    })).rejects.toThrow("memory tools refused by the test");
    expect(installed).toEqual(["SIGINT", "SIGTERM"]);
    for (const signal of signals) expect(process.listeners(signal), signal).toEqual(before.get(signal));
  }, 60_000);
});
