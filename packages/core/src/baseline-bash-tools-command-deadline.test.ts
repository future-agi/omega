import { describe, expect, it } from "vitest";
import { registerBaselineBashTools } from "./baseline-bash-tools.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

// The shell tool's deadline reserve: a caller-owned deadline caps each command and leaves headroom for the run.
function fixture() {
  const runs: Array<{ timeoutMs?: number }> = [];
  const sandbox = { mode: "local" as const, run: async (command: { timeoutMs?: number }) => {
    runs.push({ timeoutMs: command.timeoutMs }); return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false };
  } };
  const tool = registerBaselineBashTools(undefined, { permissionEnforcement: false, allowNetwork: false }).get("shell")!;
  const run = (context: Record<string, unknown>, input: JsonObject = { command: "true" }) =>
    tool.execute(input, { sandbox, ...context } as unknown as ToolExecutionContext);
  return { runs, run };
}

describe("shell command deadline reserve", () => {
  it("does not start a command once the reserve is exhausted", async () => {
    const f = fixture();
    const result = await f.run({ deadlineAtMs: Date.now() + 1_000, commandTimeoutReserveMs: 5_000 });
    expect(result).toMatchObject({ exitCode: 1, timedOut: true, stderr: "Command not started: deadline reserve exhausted." });
    expect(f.runs).toEqual([]);
  });

  it("caps the command timeout to the time left before the reserve", async () => {
    const f = fixture();
    await f.run({ deadlineAtMs: Date.now() + 60_000, commandTimeoutReserveMs: 10_000 }, { command: "true", timeoutMs: 600_000 });
    expect(f.runs).toHaveLength(1);
    expect(f.runs[0]!.timeoutMs).toBeGreaterThan(0);
    expect(f.runs[0]!.timeoutMs).toBeLessThanOrEqual(50_000);
  });

  it("rejects an invalid deadline or reserve", async () => {
    await expect(fixture().run({ deadlineAtMs: Number.NaN })).rejects.toThrow(RangeError);
    await expect(fixture().run({ deadlineAtMs: Date.now() + 60_000, commandTimeoutReserveMs: -1 })).rejects.toThrow(RangeError);
  });

  it("leaves the timeout alone without a deadline", async () => {
    const f = fixture();
    await f.run({}, { command: "true", timeoutMs: 1_234 });
    expect(f.runs).toEqual([{ timeoutMs: 1_234 }]);
  });
});
