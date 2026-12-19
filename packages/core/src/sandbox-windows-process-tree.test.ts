import { describe, expect, it } from "vitest";
import { terminateProcessTree } from "./sandbox.js";

describe("Windows local command ownership", () => {
  it("uses taskkill tree semantics for graceful abort and forced timeout", () => {
    const calls: Array<{ pid: number; force: boolean }> = [];
    terminateProcessTree(1234, "SIGTERM", "win32", (pid, force) => calls.push({ pid, force }));
    terminateProcessTree(1234, "SIGKILL", "win32", (pid, force) => calls.push({ pid, force }));
    expect(calls).toEqual([
      { pid: 1234, force: false },
      { pid: 1234, force: true },
    ]);
  });

  it("does not invoke the Windows tree operation on POSIX", () => {
    const calls: number[] = [];
    terminateProcessTree(1234, "SIGKILL", "darwin", () => calls.push(1234));
    expect(calls).toEqual([]);
  });
});
