import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelRequest, type ModelResponse, type ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCommandIo } from "./chat/types.js";
import { chatCommand } from "./chat-command.js";
import { useOwnOmegaHome } from "./chat/own-omega-home.test-helper.js";

useOwnOmegaHome();

const signals = ["SIGINT", "SIGTERM"] as const;
type Counts = Record<(typeof signals)[number], number>;

const counts = (): Counts => ({ SIGINT: process.listenerCount("SIGINT"), SIGTERM: process.listenerCount("SIGTERM") });

/** Replies with one line and records the signal listener counts at each model call, from inside the turn. */
class CountingProvider implements ModelProvider {
  readonly id = "fixture-signals";
  readonly supports = ["text"] as const;
  readonly seen: Counts[] = [];

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    this.seen.push(counts());
    return { content: "done" };
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.seen.push(counts());
    yield { kind: "model.stream.delta", content: "done" };
    yield { kind: "model.stream.completed", response: { content: "done" } };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

describe("chatCommand in-process callers and the process's signals", () => {
  let workspace: string;
  const before = new Map(signals.map(signal => [signal, [] as Function[]]));
  beforeEach(() => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-chat-signal-owner-"));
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

  const callers: ReadonlyArray<readonly [string, (provider: CountingProvider, out: string[]) => ChatCommandIo, readonly string[]]> = [
    ["neither stdin nor stdout (an in-process main())", (provider) => ({ provider }), ["hello"]],
    ["stdout only", (provider, out) => ({ provider, stdout: { write: (value: string) => { out.push(value); return true; } } }), ["hello"]],
    ["stdin and stdout", (provider, out) => ({ provider, stdout: { write: (value: string) => { out.push(value); return true; } }, stdin: lines(["hello"]) }), []],
    ["stdin and stdout on a terminal (an interactive turn)", (provider, out) => ({ provider, isTty: true, color: false, stdout: { write: (value: string) => { out.push(value); return true; } }, stdin: lines(["hello"]) }), []]
  ];

  it.each(callers)("installs no SIGINT or SIGTERM listener for a caller that injects %s", async (_name, makeIo, prompt) => {
    const provider = new CountingProvider();
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => { throw new Error(`process.exit(${code})`); });
    const expected = counts();
    const code = await chatCommand(["--model", "fixture-signals", "--no-tui", "--no-learning", "--json", ...prompt], {
      ...makeIo(provider, out),
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore()
    });
    expect(code, out.join("")).toBe(0);
    expect(provider.seen.length).toBeGreaterThan(0);
    for (const seen of provider.seen) expect(seen).toEqual(expected);
    expect(counts()).toEqual(expected);
    expect(exit).not.toHaveBeenCalled();
    const records = out.join("").split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>);
    expect(records.at(-1)).toMatchObject({ turn: 1, input: "hello", content: "done" });
  }, 60_000);
});
