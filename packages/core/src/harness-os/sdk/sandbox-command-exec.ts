// Omega Agent Harness OS - SDK: run a verified command through the harness's sandbox provider.
//
// `runGovernedCommand` and `ctx.verify` used to hand their argv to the command oracle, which spawned it
// on the host with the host environment, whatever sandbox the harness selected. This adapter turns the
// provider + workspace into the oracle's executor, so the verified command runs where `setup` and
// `ctx.exec` run: inside the workspace, with the provider's scrubbed environment, and inside the
// container for `sandbox: "container"`.

import path from "node:path";
import type { CommandExec, RealityCommandExecResult } from "../reality/types.js";
import type { SandboxProvider, SandboxWorkspace } from "../sandbox/types.js";
import { SandboxError } from "../sandbox/errors.js";
import { commandRouterOf } from "../runtime/command-routes.js";
import type { HarnessOs } from "../runtime/types.js";

/** The sandbox a verified command must run in. */
export interface VerifySandbox {
  readonly provider: SandboxProvider;
  readonly workspace: SandboxWorkspace;
  /** When it aborts, the provider ends the check's command (an agent process's stop signal). */
  readonly signal?: AbortSignal;
}

/** A provider-backed executor for the command oracle. `cwd` must resolve inside the workspace. */
export function sandboxCommandExec(sandbox: VerifySandbox): CommandExec {
  const { provider, workspace, signal } = sandbox;
  return async (spec, opts): Promise<RealityCommandExecResult> => {
    const [command, ...args] = spec.command;
    const cwd = spec.cwd === undefined ? undefined : path.relative(workspace.rootDir, path.resolve(workspace.rootDir, spec.cwd));
    try {
      const result = await provider.exec(workspace, {
        command: command ?? "",
        args,
        ...(cwd !== undefined && cwd.length > 0 ? { cwd } : {}),
        ...(spec.env !== undefined ? { env: spec.env } : {}),
        timeoutMs: opts.timeoutMs,
        maxOutputBytes: opts.maxOutputBytes,
        ...(signal !== undefined ? { signal } : {})
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        terminationReason: result.timedOut ? "timeout" : result.signal !== undefined ? "signal" : "exited",
        ...(result.signal !== undefined ? { signal: result.signal as NodeJS.Signals } : {}),
        durationMs: result.durationMs,
        truncated: result.truncated
      };
    } catch (error) {
      // The command could not start in the sandbox (bad cwd, missing binary, closed workspace): the
      // check could not run, which the oracle records as oracle_insufficient - never a pass.
      const code = error instanceof SandboxError ? error.code : "exec_failed";
      const message = error instanceof Error ? error.message : String(error);
      return {
        exitCode: 127,
        stdout: "",
        stderr: `sandbox exec failed (${code}): ${message}`,
        terminationReason: "spawn_error",
        durationMs: 0,
        truncated: false
      };
    }
  };
}

/**
 * Open a command route on `os` that runs through `sandbox`. Returns the metadata to merge into the
 * verified subject and a `close()` to call when the verify is done. Without a router (a reality handle
 * the harness did not build) nothing is routed and the oracle keeps its own executor.
 */
export function openSandboxRoute(
  os: HarnessOs,
  sandbox: VerifySandbox
): { readonly metadata: Readonly<Record<string, string>>; close(): void } {
  const router = commandRouterOf(os.reality);
  if (router === undefined) return { metadata: {}, close: () => undefined };
  const route = router.open(sandboxCommandExec(sandbox), sandbox.provider.kind);
  return { metadata: { commandRoute: route.id, sandbox: sandbox.provider.kind }, close: route.close };
}
