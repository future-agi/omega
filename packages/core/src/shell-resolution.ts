/** Resolve the POSIX shell used by Omega's shell-evaluating surfaces. */
import { accessSync, constants } from "node:fs";
import path from "node:path";

export const SUPPORTED_SHELL_NAMES = ["bash", "zsh"] as const;
export type SupportedShellName = (typeof SUPPORTED_SHELL_NAMES)[number];
export type ShellResolutionSource = "OMEGA_SHELL" | "SHELL" | "default";

export interface ResolvedShell {
  readonly name: SupportedShellName;
  /** The executable as it should be passed to spawn (a name or an absolute path). */
  readonly executable: string;
  readonly source: ShellResolutionSource;
}

export interface ShellResolutionOptions {
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam for executable lookup; production checks the executable on PATH or at its path. */
  readonly hasExecutable?: (executable: string) => boolean;
}

export class ShellResolutionError extends Error {
  readonly code: "unsupported" | "missing";
  readonly source: Exclude<ShellResolutionSource, "default"> | "default";
  readonly candidate: string;

  constructor(
    code: "unsupported" | "missing",
    source: Exclude<ShellResolutionSource, "default"> | "default",
    candidate: string,
    message: string,
  ) {
    super(message);
    this.name = "ShellResolutionError";
    this.code = code;
    this.source = source;
    this.candidate = candidate;
  }
}

const DEFAULT_SHELL = "bash";

function shellName(executable: string): SupportedShellName | undefined {
  const basename = path.posix.basename(executable.replaceAll("\\", "/"));
  return (SUPPORTED_SHELL_NAMES as readonly string[]).includes(basename)
    ? (basename as SupportedShellName)
    : undefined;
}

function executableOnPath(executable: string, env: NodeJS.ProcessEnv): boolean {
  if (executable.includes("/") || executable.includes("\\")) {
    try {
      accessSync(executable, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }
  const searchPath = process.env.PATH ?? env.PATH ?? "";
  return searchPath.split(path.delimiter).some((directory) => {
    if (directory.length === 0) return false;
    try {
      accessSync(path.join(directory, executable), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function checkedShell(
  candidate: string,
  source: ShellResolutionSource,
  hasExecutable: (executable: string) => boolean,
): ResolvedShell {
  const trimmed = candidate.trim();
  const name = shellName(trimmed);
  if (trimmed.length === 0 || name === undefined) {
    throw new ShellResolutionError(
      "unsupported",
      source,
      candidate,
      `Unsupported shell ${JSON.stringify(candidate)} from ${source}. Omega supports bash and zsh; set OMEGA_SHELL to /bin/bash or /bin/zsh.`,
    );
  }
  if (!hasExecutable(trimmed)) {
    throw new ShellResolutionError(
      "missing",
      source,
      trimmed,
      `Shell ${JSON.stringify(trimmed)} from ${source} was not found or is not executable. Install ${name}, set OMEGA_SHELL to an executable bash/zsh path, or unset OMEGA_SHELL.`,
    );
  }
  return { name, executable: trimmed, source };
}

/**
 * Select the shell used for commands that evaluate POSIX syntax.
 *
 * OMEGA_SHELL is an explicit override and therefore fails loudly when it is unsupported or missing. A
 * supported SHELL is honored next; an unrelated login shell (fish, Nushell, PowerShell, and so on) is
 * outside this slice and falls back to bash. The fallback is still checked so a broken installation gets
 * an actionable error instead of an opaque spawn failure.
 */
export function resolveShell(options: ShellResolutionOptions = {}): ResolvedShell {
  const env = options.env ?? process.env;
  const hasExecutable =
    options.hasExecutable ?? ((executable: string) => executableOnPath(executable, env));
  const override = env.OMEGA_SHELL?.trim();
  if (override !== undefined && override.length > 0) {
    return checkedShell(override, "OMEGA_SHELL", hasExecutable);
  }
  const loginShell = env.SHELL?.trim();
  if (loginShell !== undefined && loginShell.length > 0 && shellName(loginShell) !== undefined) {
    return checkedShell(loginShell, "SHELL", hasExecutable);
  }
  return checkedShell(DEFAULT_SHELL, "default", hasExecutable);
}

export function shellResolutionDescription(shell: ResolvedShell): string {
  return `${shell.name} (${shell.executable}, from ${shell.source})`;
}

export function shellResolutionErrorDescription(error: unknown): string {
  return error instanceof ShellResolutionError
    ? error.message
    : error instanceof Error
      ? error.message
      : String(error);
}
