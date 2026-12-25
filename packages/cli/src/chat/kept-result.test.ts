import { SandboxProtectedPathMutationError, type SandboxCommandResult } from "@omega/core";
import { describe, expect, it } from "vitest";
import { keepingResult, pathChangeOf } from "./kept-result.js";

const RESULT: SandboxCommandResult = {
  exitCode: 0,
  stdout: "pushed\n",
  stderr: "",
  timedOut: false,
};
const changed = (result: SandboxCommandResult | undefined, more = "", reverted = false) => {
  const text =
    "Sandbox anti-leak policy detected command mutation of protected path: .git (the command ran and exited 0; its changes stay)";
  return new SandboxProtectedPathMutationError(`${text}${more}`, ".git", result, reverted);
};
const failing = (error: Error) => () => Promise.reject(error);

describe("a command that ran while a protected path changed", () => {
  it("keeps its output and exit code, with a line that says so", async () => {
    const result = await keepingResult(failing(changed(RESULT)));
    expect(result).toMatchObject({ exitCode: 0, stdout: "pushed\n" });
    expect(result.stderr).toBe(
      "omega: .git changed while this command ran, by it or by another program. The change of .git stays. The command need not run again for this.\n",
    );
    expect(pathChangeOf({ ...result })).toBe(`protected path: ${result.stderr.slice(7, -1)}`);
  });

  it("counts further paths, and does not call a stopped command complete", async () => {
    const more = " (and 2 more protected paths, reported to onViolation)";
    const { stderr } = await keepingResult(
      failing(changed({ ...RESULT, stderr: "x", timedOut: true }, more)),
    );
    expect(stderr).toBe(
      "x\nomega: .git and 2 more protected paths changed while this command ran, by it or by another program. The change of .git stays.\n",
    );
  });

  it("reads the other words of the same finding too", async () => {
    const text =
      "Sandbox anti-leak policy: .aws changed while the command ran, by the command or another program (the command ran and exited 0; its changes stay)";
    const { stderr } = await keepingResult(
      failing(new SandboxProtectedPathMutationError(text, ".aws", RESULT)),
    );
    expect(stderr).toContain("omega: .aws changed while this command ran");
    const unsure =
      "Sandbox anti-leak policy cannot confirm that every process has ended (the command ran)";
    const other = await keepingResult(
      failing(new SandboxProtectedPathMutationError(unsure, ".git", RESULT)),
    );
    expect(other.stderr).toBe(`omega: ${unsure}\n`);
  });

  it("says when Omega put the path back", async () => {
    const { stderr } = await keepingResult(failing(changed(RESULT, "", true)));
    expect(stderr).toContain("Omega put .git back.");
  });

  it("throws on what stopped a command before it ran", async () => {
    await expect(keepingResult(failing(new Error("refused")))).rejects.toThrow("refused");
    await expect(keepingResult(failing(changed(undefined)))).rejects.toThrow(
      "protected path: .git",
    );
    expect(pathChangeOf({ exitCode: 1, stderr: "omega: something else\n" })).toBeUndefined();
  });
});
