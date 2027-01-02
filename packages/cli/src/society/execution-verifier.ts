/**
 * Thin CLI wrapper over `@omega/core/society-coordination`'s headless execution verifier.
 *
 * Delegates all verification, confinement policy, and opt-in logic to
 * `@omega/core/society-coordination` while wiring CLI-specific defaults:
 * - {@link societyShareToolsSandbox} for confined node execution
 * - unattended local scratch sandbox for opt-in python verification
 * - {@link maskCaughtErrorText}, {@link maskForDisplay}, and {@link cutForDisplay} for registered
 *   CLI credential masking on failure diagnostics
 */
import { LocalSandbox, resolveSandboxShellConfinement } from "@omega/core";
import {
  classifyVerdict,
  createExecutionVerifier as createCoreExecutionVerifier,
  extractRunnableBlock,
  NOTHING_RUNNABLE_REASON,
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type ExecutionVerdict,
  type ExecutionVerifierOptions,
  type RunnableBlock,
  type RunnableLang,
  type VerdictClass,
  type VerifierEnv,
  type VerifierNodeConfinement,
  type VerifierNodeSandbox,
  type VerifierPythonSandbox,
  type VerifierSandbox,
} from "@omega/core/society-coordination";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { maskCaughtErrorText } from "../environment-variable-name.js";
import { ownField } from "../own-fields.js";
import { societyShareToolsSandbox } from "./share-tools-sandbox.js";

export {
  classifyVerdict,
  extractRunnableBlock,
  NOTHING_RUNNABLE_REASON,
  OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV,
  resolveSocietyVerifyUnconfined,
  SocietyVerifyUnconfinedValueError,
  societyVerifyUnconfinedNotice,
  type ExecutionVerdict,
  type ExecutionVerifierOptions,
  type RunnableBlock,
  type RunnableLang,
  type VerdictClass,
  type VerifierEnv,
  type VerifierNodeConfinement,
  type VerifierNodeSandbox,
  type VerifierPythonSandbox,
  type VerifierSandbox,
};

function createCliPythonSandbox(dir: string): VerifierPythonSandbox {
  const required = new LocalSandbox({ mode: "local", root: dir, confineShell: "required" });
  const { shell } = required.describeConfinement();
  return shell.mechanism === "linux-landlock" && shell.mountNamespace?.enforced === false
    ? new LocalSandbox({ mode: "local", root: dir, confineShell: "auto", unattended: true })
    : required;
}

function firstCliStderrLine(stderr: string | undefined): string {
  const line = maskForDisplay(stderr ?? "")
    .trim()
    .split("\n")
    .filter((l) => l.length > 0)
    .pop();
  return line === undefined ? "" : `: ${cutForDisplay(line, 160)}`;
}

export function createExecutionVerifier(
  sandbox: VerifierSandbox,
  options: ExecutionVerifierOptions = {},
): (input: {
  readonly goal: string;
  readonly artifact: string;
  readonly nodeId: string;
  readonly depthRemaining: number;
}) => Promise<ExecutionVerdict> {
  const hasOptions = options !== undefined && options !== null && typeof options === "object";
  return createCoreExecutionVerifier(sandbox, {
    ...options,
    nodeSandbox:
      (hasOptions ? ownField(options, "nodeSandbox") : undefined) ??
      ((root: string) => societyShareToolsSandbox({ root })),
    createPythonSandbox:
      (hasOptions ? ownField(options, "createPythonSandbox") : undefined) ?? createCliPythonSandbox,
    maskErrorText:
      (hasOptions ? ownField(options, "maskErrorText") : undefined) ?? maskCaughtErrorText,
    formatStderr:
      (hasOptions ? ownField(options, "formatStderr") : undefined) ?? firstCliStderrLine,
    resolveConfinement:
      (hasOptions ? ownField(options, "resolveConfinement") : undefined) ??
      resolveSandboxShellConfinement,
  });
}
