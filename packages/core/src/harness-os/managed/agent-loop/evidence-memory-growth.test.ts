/** The notes an agent's tool steps leave in memory grow with the number of steps, not with its square. */
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";

import { createMemoryScopeRef } from "../../../harness-os-contracts.js";
import { createMemoryEventLog } from "../../../harness-os-memory-event-log.js";
import type { JsonObject, ToolCall, ToolResult } from "../../../types.js";
import { createGuardedMemoryEventLog } from "../../runtime/guarded-memory.js";
import type { ManagedMemoryAppend, ManagedTaskExecutionContext } from "../types.js";
import { commitTurnEvidence } from "./evidence.js";
import { ToolOutputCaptureBudget } from "./tool-output.js";

const dir = mkdtempSync(path.join(tmpdir(), "omega-step-notes-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it("saves notes of one size for every step of 60 runs, and still finds a real contradiction", async () => {
  const filePath = path.join(dir, "events.jsonl");
  const log = createGuardedMemoryEventLog(createMemoryEventLog({ filePath, fsync: false }));
  const scope = createMemoryScopeRef({ id: "scope-agent", scope: "agent", agentId: "agent-1" });
  const save = (input: ManagedMemoryAppend) =>
    log.append({
      kind: input.kind ?? "observe",
      scope,
      producer: { id: "agent-1", source: "runtime" },
      content: {
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.data !== undefined ? { data: input.data } : {}),
      },
    });
  const run = async (n: number): Promise<number> => {
    const ctx = {
      task: { id: `task-${String(n).padStart(3, "0")}`, stepResults: [] },
      spec: { id: "agent-1" },
      workspace: { id: "workspace-1", rootDir: dir },
      sandbox: { collectArtifacts: async () => [] },
      appendMemory: save,
      commitStep: async () => undefined,
    } as unknown as ManagedTaskExecutionContext;
    const turnCalls: ToolCall[] = Array.from({ length: 5 }, (_, step) => ({
      id: `call-${step}`,
      name: "grep",
      arguments: { pattern: "x" },
    }));
    const before = n === 0 ? 0 : statSync(filePath).size;
    await commitTurnEvidence({
      ctx,
      turnCalls,
      resultsByCallId: new Map(
        turnCalls.map((call): [string, ToolResult] => [
          call.id,
          { callId: call.id, name: "grep", ok: true, output: "none" } as ToolResult,
        ]),
      ),
      narration: {},
      turnSpend: { costUsd: 0, tokens: 0 },
      nextIndex: 0,
      isWriter: () => false,
      outputBudget: new ToolOutputCaptureBudget(),
    });
    return statSync(filePath).size - before;
  };
  const sizes: number[] = [];
  for (let n = 0; n < 60; n += 1) sizes.push(await run(n));
  expect(log.list()).toHaveLength(300);
  expect(sizes[59]! - sizes[0]!).toBeLessThan(100); // only the sequence numbers get longer
  expect(
    log.list().map((event) => (event.metadata!.memoryGuard as JsonObject).verdict),
  ).not.toContain("flagged");

  const first = save({ kind: "claim", text: "the api rate limit is 100 per minute" });
  const second = save({ kind: "claim", text: "the api rate limit is 500 per minute" });
  expect((second.metadata!.memoryGuard as JsonObject).contradictions).toEqual([
    expect.objectContaining({ existingEventId: first.id }),
  ]);
});
