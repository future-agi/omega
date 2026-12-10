import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { main } from "./cli-main.js";

describe("nested help returns before reading evidence or memory", () => {
  const previousExitCode = process.exitCode;
  afterEach(() => {
    process.exitCode = previousExitCode;
    vi.restoreAllMocks();
  });

  it.each([
    ["bench", "attempt-feedback"], ["bench", "strategy-feedback"],
    ["bench", "bridge-verify"], ["bench", "bridge-verification"], ["bench", "verify-bridge"],
    ["memory", "conflict"], ["memory", "conflicts"],
  ])("answers %s %s help before argument validation or store access", async (family, command) => {
    const read = vi.spyOn(FileMemoryStore.prototype, "listLinks").mockRejectedValue(new Error("Help opened memory"));
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => { output += String(chunk); return true; });
    for (const flag of ["--help", "-h"]) {
      output = ""; process.exitCode = undefined;
      await main([family!, command!, flag]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(output).toContain(`omega ${family}`);
      expect(output).not.toContain("memory conflicts: 0 open");
      expect(read).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["bench", "attempt-feedback", "--official-feedback", "/missing/evidence.json", "--out", "/missing/output.json"],
    ["bench", "bridge-verify", "/missing/run.json", "--out", "/missing/output.json"],
    ["memory", "conflict", "resolve", "missing-link", "--action", "accept-target", "--store", "/missing/store.json"],
  ])("help wins over supplied input and output paths: %j", async (...args) => {
    let output = "";
    vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += String(chunk); return true; });
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => { output += String(chunk); return true; });
    process.exitCode = undefined;
    await main([...args, "--help"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(output).toContain(`omega ${args[0]}`);
    expect(output).not.toContain("ENOENT");
  });
});
