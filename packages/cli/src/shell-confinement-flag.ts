import type { SandboxShellConfinementMode } from "@omega/core";
import { resolveChatShellConfinement, unknownShellConfinementNotice } from "./chat/sandbox-policy.js";
import { OmegaCliUsageError } from "./cli-strict-flags.js";

/**
 * `--confine-shell auto|required|off` on `omega code-worker chat`/`repl` and `omega web` (audit L05-F18, decision D4).
 *
 * Both surfaces ran every shell command unconfined (`confineShell` unset, or `"off"`), so a command could read and
 * write anywhere on the host while the file tools refused the same paths; only `omega chat` defaulted to `auto`.
 * They now default to `auto` as chat does: the host kernel keeps a command's writes inside the workspace and denies
 * reads of the protected secret paths where it can (macOS seatbelt today; elsewhere `auto` runs unconfined and the
 * sandbox's confinement report says so). `required` refuses to run a command where confinement is unavailable, and
 * `off` is the explicit opt-out. Without the flag, `OMEGA_SHELL_CONFINEMENT` decides, read as `omega chat` reads it: a
 * word that names no mode counts as `required`, and is said on stderr ({@link sayUnknownShellConfinement}).
 */
export const SHELL_CONFINEMENT_FLAG = "--confine-shell";

const MODES: readonly SandboxShellConfinementMode[] = ["auto", "required", "off"];

/** The mode the flag, else the environment, selects. Throws {@link OmegaCliUsageError} (exit 2) for any other flag value. */
export function resolveSurfaceShellConfinement(
  args: readonly string[],
  env: Record<string, string | undefined> = process.env
): SandboxShellConfinementMode {
  const index = args.indexOf(SHELL_CONFINEMENT_FLAG);
  if (index < 0) return resolveChatShellConfinement(env);
  const problem = shellConfinementFlagProblem(args);
  if (problem !== undefined) throw new OmegaCliUsageError(problem);
  return args[index + 1] as SandboxShellConfinementMode;
}

/** Why the `--confine-shell` value is refused, or `undefined` when the flag is absent or names one of the three modes. */
export function shellConfinementFlagProblem(args: readonly string[]): string | undefined {
  const index = args.indexOf(SHELL_CONFINEMENT_FLAG);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value !== undefined && (MODES as readonly string[]).includes(value)) return undefined;
  return `${SHELL_CONFINEMENT_FLAG} takes auto, required or off (got ${value === undefined ? "nothing" : JSON.stringify(value)}).`;
}

/** Said once at the start of `omega <surface>`: `OMEGA_SHELL_CONFINEMENT` decides the mode with a word that names none. */
export function sayUnknownShellConfinement(surface: string, args: readonly string[]): void {
  const notice = unknownShellConfinementNotice(process.env, args.includes(SHELL_CONFINEMENT_FLAG) ? "auto" : undefined); // with the flag only the managed settings are left to name
  if (notice !== undefined) process.stderr.write(`omega ${surface}: ${notice}\n`);
}
