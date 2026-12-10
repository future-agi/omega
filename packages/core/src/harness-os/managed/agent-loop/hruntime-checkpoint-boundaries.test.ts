import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../../../types.js";
import { readTranscriptCheckpointState, transcriptCheckpointPath, writePendingTranscriptCheckpoint, writeTranscriptCheckpoint } from "./checkpoint.js";

// checkpoint.ts uses node:fs directly, not runtime/persistence.ts. Intercept only this test's exact target.
const fault = vi.hoisted(() => ({ target: "", boundary: "", hits: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    writeFileSync: (...args: Parameters<typeof real.writeFileSync>) => {
      if (String(args[0]).startsWith(`${fault.target}.tmp-`) && fault.boundary === "partial-write") {
        fault.hits += 1;
        real.writeFileSync(args[0], "{\"protocol\":", "utf8");
        throw new Error("fixture-partial-write");
      }
      return real.writeFileSync(...args);
    },
    renameSync: (...args: Parameters<typeof real.renameSync>) => {
      if (String(args[1]) === fault.target && fault.boundary !== "" && fault.boundary !== "partial-write") {
        fault.hits += 1;
        if (fault.boundary === "after-rename") real.renameSync(...args);
        throw new Error(`fixture-${fault.boundary}`);
      }
      return real.renameSync(...args);
    }
  };
});
const dirs: string[] = [];
afterEach(() => {
  fault.target = ""; fault.boundary = ""; fault.hits = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const prior: readonly Message[] = [
  { role: "user", content: "initial" },
  { role: "assistant", content: "completed", toolCalls: [{ id: "done", name: "fixture", arguments: {} }] },
  { role: "tool", name: "fixture", toolCallId: "done", content: "prior-result" }
];
const pending: readonly Message[] = [...prior, {
  role: "assistant", content: "review", toolCalls: [{ id: "pending", name: "fixture", arguments: { exact: true } }]
}];
const committed: readonly Message[] = [...pending, { role: "tool", name: "fixture", toolCallId: "pending", content: "new-result" }];
const cases = [undefined, "nested:child"].flatMap((scope) => [false, true].flatMap((strict) =>
  ["partial-write", "before-rename", "after-rename"].map((boundary) => ({ scope, strict, boundary }))));

describe("HR-R1 interrupted replacement of an existing transcript", () => {
  it.each(cases)("$boundary scope=$scope mandatoryPending=$strict reopens only a complete checkpoint", async ({ scope, strict, boundary }) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-hr-transcript-"));
    dirs.push(root);
    writeTranscriptCheckpoint(root, prior, 1, scope);
    const target = transcriptCheckpointPath(root, scope);
    const oldBytes = readFileSync(target, "utf8");
    const oldState = readTranscriptCheckpointState(root, scope);
    fault.target = target; fault.boundary = boundary;
    const write = () => strict
      ? writePendingTranscriptCheckpoint(root, pending, 1, scope, undefined, "retain exact action")
      : writeTranscriptCheckpoint(root, committed, 2, scope);
    if (strict) expect(write).toThrow(`fixture-${boundary}`);
    else expect(write).not.toThrow();
    expect(fault.hits).toBe(1);
    fault.boundary = "";
    vi.resetModules();
    const reopened = await import("./checkpoint.js");
    const actual = reopened.readTranscriptCheckpointState(root, scope);
    if (boundary === "after-rename") {
      expect(actual).toMatchObject({ messages: strict ? pending : committed, turns: strict ? 1 : 2 });
      if (strict) expect(actual?.pendingToolTurn).toEqual({ index: 1, reasoning: "retain exact action" });
      else expect(actual?.pendingToolTurn).toBeUndefined();
    } else {
      expect(readFileSync(target, "utf8")).toBe(oldBytes);
      expect(actual).toEqual(oldState);
    }
    expect(readdirSync(path.dirname(target)).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });
});
