import type { RunOutput } from "@omega/core";
import type { TerminalBenchTask } from "@omega/bench";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadBenchFamily, printBenchRun } from "./cli-main.js";

// The printer's verdict line comes from @omega/agent-harness, which cli-main loads with the bench family (bench() awaits
// loadBenchFamily) rather than at import (#12848, startup slice 2); a direct caller of the printer loads it first.
beforeAll(async () => {
  await loadBenchFamily();
});

// The Terminal-Bench run summary prints the one shared Verification line only when the run's verifier was active.
function summary(verificationVerdict?: RunOutput["verificationVerdict"]): string {
  let text = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    text += String(chunk);
    return true;
  }) as typeof process.stdout.write);
  try {
    printBenchRun({
      task: { id: "task-1" } as unknown as TerminalBenchTask,
      providerId: "scripted",
      sandboxMode: "local",
      output: {
        id: "run-1",
        traceId: "trace-1",
        content: "done",
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        ...(verificationVerdict !== undefined ? { verificationVerdict } : {})
      } as unknown as RunOutput,
      json: false
    });
  } finally {
    write.mockRestore();
  }
  return text;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("printBenchRun verification line", () => {
  it("shows the refuted line when the verifier refuted the delivered answer", () => {
    const text = summary("refuted");
    expect(text).toContain("Verification: refuted — the run's verifier rejected this answer");
    expect(text.indexOf("Verification:")).toBeLessThan(text.indexOf("Final output: done"));
  });

  it("prints no Verification line when the run carries no verdict", () => {
    const text = summary();
    expect(text).toContain("Final output: done");
    expect(text).not.toContain("Verification:");
  });
});
