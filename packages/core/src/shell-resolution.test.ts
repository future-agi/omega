import { describe, expect, it } from "vitest";
import {
  planTerminalExecCommand,
  resolveShell,
  shellResolutionDescription,
  ShellResolutionError,
  terminalExecSpawnArgv,
} from "./index.js";

describe("resolveShell", () => {
  const installed =
    (...executables: string[]) =>
    (executable: string): boolean =>
      executables.includes(executable);

  it("prefers OMEGA_SHELL over SHELL and preserves the selected executable", () => {
    const shell = resolveShell({
      env: { OMEGA_SHELL: "/opt/bin/zsh", SHELL: "/bin/bash" },
      hasExecutable: installed("/opt/bin/zsh", "/bin/bash"),
    });

    expect(shell).toEqual({ name: "zsh", executable: "/opt/bin/zsh", source: "OMEGA_SHELL" });
    expect(shellResolutionDescription(shell)).toBe("zsh (/opt/bin/zsh, from OMEGA_SHELL)");
    expect(
      terminalExecSpawnArgv(
        planTerminalExecCommand("echo selected && true", [], "darwin"),
        shell.executable,
      ),
    ).toEqual(["/opt/bin/zsh", "-lc", "echo selected && true"]);
  });

  it("uses a supported SHELL when no Omega override is set", () => {
    expect(
      resolveShell({
        env: { SHELL: "/usr/local/bin/bash" },
        hasExecutable: installed("/usr/local/bin/bash"),
      }),
    ).toEqual({
      name: "bash",
      executable: "/usr/local/bin/bash",
      source: "SHELL",
    });
  });

  it("falls back to bash for a login shell outside this POSIX slice", () => {
    expect(
      resolveShell({ env: { SHELL: "/usr/bin/fish" }, hasExecutable: installed("bash") }),
    ).toEqual({
      name: "bash",
      executable: "bash",
      source: "default",
    });
  });

  it("rejects an explicit unsupported override with a migration path", () => {
    expect(() =>
      resolveShell({ env: { OMEGA_SHELL: "/usr/bin/fish" }, hasExecutable: installed("bash") }),
    ).toThrow('Unsupported shell "/usr/bin/fish" from OMEGA_SHELL. Omega supports bash and zsh');
  });

  it("reports a supported but missing shell as an actionable error", () => {
    try {
      resolveShell({ env: { SHELL: "/usr/bin/zsh" }, hasExecutable: installed("bash") });
      throw new Error("expected shell resolution to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(ShellResolutionError);
      expect((error as ShellResolutionError).code).toBe("missing");
      expect((error as Error).message).toContain(
        'Shell "/usr/bin/zsh" from SHELL was not found or is not executable',
      );
      expect((error as Error).message).toContain("Install zsh");
    }
  });
});
