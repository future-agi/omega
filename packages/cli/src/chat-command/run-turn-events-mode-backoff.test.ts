import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";

it("ends a --json --events turn interrupted during retry backoff without a run.retry record", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "omega-chat-events-backoff-"));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  // Operator notices go to stderr in events mode; keep them out of the test output.
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  onTestFinished(() => { vi.restoreAllMocks(); });
  let attempts = 0;
  const provider: ModelProvider = {
    id: "fixture-events-backoff",
    supports: ["text"],
    async generate() { throw new Error("expected streaming provider call"); },
    async *stream(): AsyncIterable<ModelStreamEvent> {
      attempts++;
      yield { kind: "model.stream.delta", content: "discarded reply" };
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
  const code = await chatCommand(["--json", "--events", "--model", provider.id, "--max-retries", "1", "--session", "events-backoff"], {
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
  const records = stdout.trim().split("\n").map((line) => JSON.parse(line) as { protocol: string; type: string; status?: string });
  expect(records.every((row) => row.protocol === "omega-events/v1")).toBe(true);
  expect(records[0]).toMatchObject({ type: "run.started" });
  expect(records.map((row) => row.type)).not.toContain("run.retry");
  expect(records.filter((row) => row.type === "run.finished")).toHaveLength(1);
  expect(records.at(-1)).toMatchObject({ type: "run.finished", status: "interrupted" });
});
