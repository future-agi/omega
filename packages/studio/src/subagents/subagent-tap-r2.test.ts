// What the tap keeps of a subagent's output: a supervisor-direct terminal event (it carries `command`, no `program`)
// keeps a short stdout preview; a value-free terminal event (a spawn a tool started: `program` and `argCount`, no
// `command`) keeps none, and says it is value-free. Arguments, cwd, stderr and the summary stay in the trace.
import { describe, expect, it } from "vitest";
import type { TraceEvent } from "@omega/core";
import { STUDIO_SUBAGENT_OUTPUT_CHARS } from "@omega/studio-protocol";
import { studioSubagentEventOf } from "./subagent-tap.js";

const at = "2026-01-01T00:00:00.000Z";
const traceEvent = (kind: string, data: unknown): TraceEvent => ({ id: "e", traceId: "t", runId: "r", kind, timestamp: at, data } as unknown as TraceEvent);

describe("studioSubagentEventOf output", () => {
  it("keeps a supervisor-direct spawn's stdout preview, cut, and nothing else of its output", () => {
    const finished = studioSubagentEventOf(traceEvent("subagent.finished", {
      id: "run_1", status: "succeeded", command: "/bin/secret", args: ["k-value"], cwd: "/tmp/x", durationMs: 5, exitCode: 0, summary: "summary text",
      evidence: { stdoutPreview: "z".repeat(STUDIO_SUBAGENT_OUTPUT_CHARS + 30), stderrPreview: "err text" }
    }));
    expect(finished).toMatchObject({ phase: "finished", valueFree: false });
    expect(finished!.outputPreview).toBe("z".repeat(STUDIO_SUBAGENT_OUTPUT_CHARS));
    expect(JSON.stringify(finished)).not.toMatch(/secret|k-value|\/tmp\/x|err text|summary text/);
  });

  it("keeps no output for a value-free (tool-started) spawn", () => {
    const finished = studioSubagentEventOf(traceEvent("subagent.failed", {
      id: "run_2", status: "failed", program: "node", argCount: 2, durationMs: 5, exitCode: 1, summary: "masked",
      evidence: { program: "node", argCount: 2, stdoutPreview: "tool output", stderrPreview: "tool err" }
    }));
    expect(finished).toMatchObject({ phase: "failed", valueFree: true, outputPreview: null, exitCode: 1 });
    expect(JSON.stringify(finished)).not.toMatch(/tool output|tool err|masked/);
  });

  it("says why a helper was stopped when its trace does, and nothing for any other end", () => {
    const stopped = { id: "run_5", status: "cancelled", program: "node", argCount: 2, durationMs: 5, exitCode: 1, code: "turn_ended", message: "Stopped because the turn ended." };
    expect(studioSubagentEventOf(traceEvent("subagent.cancelled", stopped))).toMatchObject({ phase: "cancelled", code: "turn_ended", message: null });
    expect(studioSubagentEventOf(traceEvent("subagent.failed", stopped))).toMatchObject({ phase: "failed", code: null });
  });

  it("an inherited evidence or command is not read", () => {
    const data = Object.assign(Object.create({ command: "/bin/inherited", evidence: { stdoutPreview: "inherited" } }) as object, {
      id: "run_3", status: "succeeded", durationMs: 1, exitCode: 0
    });
    const finished = studioSubagentEventOf(traceEvent("subagent.finished", data));
    expect(finished).toMatchObject({ outputPreview: null });
    expect(JSON.stringify(finished)).not.toContain("inherited");
    const ownCommand = studioSubagentEventOf(traceEvent("subagent.finished", {
      id: "run_4", status: "succeeded", command: "/bin/x", durationMs: 1, exitCode: 0, evidence: Object.create({ stdoutPreview: "inherited" }) as object
    }));
    expect(ownCommand).toMatchObject({ valueFree: false, outputPreview: null });
  });
});
