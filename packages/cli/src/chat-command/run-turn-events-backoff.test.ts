import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

it("omits the failed attempt from a pipe --json turn interrupted during retry backoff", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "omega-chat-backoff-"));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  let attempts = 0;
  const provider: ModelProvider = {
    id: "fixture-backoff",
    supports: ["text"],
    async generate() { throw new Error("expected streaming provider call"); },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      attempts++;
      yield { kind: "model.stream.delta", content: "discarded reply" };
      yield { kind: "model.stream.tool_call", toolCall: { id: "discarded-call", name: "file_read", arguments: { path: "README.md" } } };
      throw new Error("503 Service Unavailable");
    },
  };

  let stdout = "";
  let interrupt: (() => void) | undefined;
  // The injected sleep is reached after the failed run settles, before a retry starts.
  const sleep = vi.fn(async () => {
    if (!interrupt) throw new Error("no active turn to interrupt");
    interrupt();
  });
  const code = await chatCommand(["--json", "--model", provider.id, "--max-retries", "1", "--session", "backoff"], {
    workspace,
    provider,
    isTty: false,
    env: { OMEGA_HOME: join(workspace, "home") },
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    stdout: { write(chunk) { stdout += chunk; return true; } },
    stdin: (async function* () { yield "ping"; yield "/exit"; })(),
    onTurnStart: (_turn, abort) => { interrupt = abort; },
    sleep,
  });

  expect(code).toBe(0);
  expect(sleep).toHaveBeenCalledTimes(1);
  expect(attempts).toBe(1);
  const records = stdout.trim().split("\n").map((line) => JSON.parse(line));
  expect(records).toEqual([expect.objectContaining({
    turn: 1, input: "ping", interrupted: true, content: "", events: [], toolCalls: [], toolResults: [],
  })]);
  expect(records[0]).not.toHaveProperty("error");
});
