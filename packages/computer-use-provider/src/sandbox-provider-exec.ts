/** Runs a computer-use desktop's commands through a Core sandbox provider, so a desktop can live in a Core sandbox that keeps one display between calls. */
import type { SandboxProvider, SandboxWorkspace } from "@omega/core";

import { ComputerDesktopError } from "./desktop-error.js";
import { attachFaultStderr } from "./file-transfer.js";
import { ownOption } from "./own-options.js";
import type { SandboxExec } from "./sandbox-desktop.js";

/** The most characters of a command's stderr the adapter returns. */
const MAX_STDERR_CHARS = 8192;

export { ComputerDesktopError, type ComputerDesktopErrorReason } from "./desktop-error.js";

/** The `kind` of Core's container sandbox provider. */
const CONTAINER_PROVIDER_KIND = "container";

/** What to do instead of a container-kind provider, then why it cannot hold a desktop. The reason code is `provider_cannot_host_desktop`. */
const CONTAINER_PROVIDER_REFUSAL =
  "Use createMachineDesktop instead: const { desktop, close } = await createMachineDesktop(). "
  + "A container provider starts a new container for each command, so it cannot keep a display open.";

/** A provider error code is kept only when it is a short lowercase identifier; anything else may be text the provider quoted. */
const PROVIDER_ERROR_CODE = /^[a-z_]{1,40}$/;

/** The default cap, in bytes of base64 text, on one command's output: 32 MiB. */
const DEFAULT_MAX_OUTPUT_BYTES = 33_554_432;

/**
 * The one script every call runs. Its first positional parameter is a fixed marker, `b64` when the command has stdin
 * (sent as base64 text, since the provider's stdin is a string) and `none` when it has none; the program and its
 * arguments follow, so none of them becomes script text. Stdin is decoded into a temp file and the program reads that
 * file. The program's stdout and stderr go to files: an app started by `xdotool exec` must not keep an output pipe
 * open, and base64 carries binary output across a text-only channel. A trailer line `#<byte count> <exit status>` after the base64
 * body lets the adapter detect a cut the provider did not flag, and a result whose exit code differs from the status in band. The output is copied once before it is encoded, so a
 * process the command left running cannot make the count and the body disagree.
 */
const WRAPPER = [
  'm=$1; shift',
  'i= o= e= p=',
  'trap \'rm -f "$i" "$o" "$e" "$p"\' EXIT',
  'trap \'exit 143\' TERM HUP INT PIPE',
  'for t in "$1" xdotool scrot base64 mktemp mkdir head rm wc cat tail; do command -v "$t" >/dev/null 2>&1 || { printf \'the sandbox has no %s on PATH: a computer desktop needs an X display, xdotool, scrot and GNU coreutils (base64, mktemp, mkdir, head, rm, wc, cat, tail, realpath, mv, stat, dd, sha256sum, chmod)\\n\' "$t" >&2; exit 127; }; done',
  'i=$(mktemp) && o=$(mktemp) && e=$(mktemp) && p=$(mktemp) || exit 125',
  'if [ "$m" = b64 ]; then base64 -d >"$i" || exit 125; fi',
  'if [ "$m" = b64 ]; then "$@" <"$i" >"$o" 2>"$e"; else "$@" </dev/null >"$o" 2>"$e"; fi; s=$?',
  'cat "$o" >"$p" || s=125',
  'base64 <"$p" || s=125',
  'n=$(wc -c <"$p"); n=$((n)); printf \'\\n#%s %s\\n\' "$n" "$s"',
  'tail -c 4096 "$e" >&2',
  'exit $s'
].join("\n");

/** Options for {@link sandboxExecFromProvider}. */
export interface SandboxExecFromProviderOptions {
  /** The most bytes of base64 output one command may return; a longer result is rejected. @default 33554432 */
  readonly maxOutputBytes?: number;
}

/**
 * Adapts a Core {@link SandboxProvider} workspace to the executor a {@link SandboxComputerDesktop} takes, so
 * `new SandboxComputerDesktop({ exec: sandboxExecFromProvider(provider, workspace) })` drives a desktop in an
 * E2B or Daytona sandbox with a desktop template, or in a machine container of the desktop image (`createMachineExecSandboxProvider`). Output comes back as base64, so screenshots keep their bytes. A result that
 * was cut, timed out or was cancelled is rejected, since a cut PNG can still look whole; a length trailer
 * after the base64 body catches a cut the provider did not flag. Stdin travels as base64, so any bytes reach the command. The sandbox's image
 * holds the X display and the tools; the adapter starts neither and refuses a container-kind provider at once (each command there runs in a fresh container). A provider error reaches the caller as `the sandbox exec failed (<code>)` with a `code` property when its code is an identifier, and carries none of its cause, detail or message.
 */
export function sandboxExecFromProvider(provider: SandboxProvider, workspace: SandboxWorkspace, options?: SandboxExecFromProviderOptions): SandboxExec {
  // The container provider runs every command in a fresh container, so no display or window outlives a call: refuse it before any exec.
  if (ownOption(provider, "kind") === CONTAINER_PROVIDER_KIND) throw new ComputerDesktopError("provider_cannot_host_desktop", CONTAINER_PROVIDER_REFUSAL);
  const configured = options === undefined ? undefined : ownOption(options, "maxOutputBytes");
  const maxOutputBytes = configured ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new Error("maxOutputBytes must be a positive integer");
  return async (command, args, execOptions) => {
    const stdin = execOptions?.stdin === undefined ? undefined : Buffer.from(execOptions.stdin).toString("base64");
    let result: Awaited<ReturnType<SandboxProvider["exec"]>>;
    try {
      result = await provider.exec(workspace, {
        command: "sh",
        args: ["-c", WRAPPER, "omega-desktop-exec", stdin === undefined ? "none" : "b64", command, ...args],
        ...(execOptions?.env === undefined ? {} : { env: execOptions.env }),
        ...(execOptions?.timeoutMs === undefined ? {} : { timeoutMs: execOptions.timeoutMs }),
        maxOutputBytes,
        ...(stdin === undefined ? {} : { stdin })
      });
    } catch (error) {
      // A provider error may quote the arguments or the stdin: only its `code`, and only an identifier, travels on. No cause, detail or message does.
      const code = providerErrorCode(error);
      throw code === undefined ? new Error("the sandbox exec failed") : Object.assign(new Error(`the sandbox exec failed (${code})`), { code });
    }
    // Each fault below carries the command's stderr, kept out of its message: a write that ran to its rename and printed its tag is proven by it.
    const fault = (message: string, reason?: "exec_timed_out"): Error =>
      attachFaultStderr(reason === undefined ? new Error(message) : new ComputerDesktopError(reason, message), result.stderr.slice(0, MAX_STDERR_CHARS));
    if (result.truncated || result.stdout.length > maxOutputBytes) throw fault("the sandbox exec output was cut at the size limit");
    if (result.timedOut) throw fault("the sandbox exec timed out", "exec_timed_out");
    if (result.cancelled === true) throw fault("the sandbox exec was cancelled");
    // The wrapper's early exits (a missing tool, no temp file) print nothing on stdout, so there is no trailer to read.
    let stdout: Uint8Array = new Uint8Array();
    if (result.stdout.length > 0 || result.exitCode === 0) {
      let body: { readonly bytes: Uint8Array; readonly status: number };
      try {
        body = readBody(result.stdout);
      } catch (error) {
        throw fault(error instanceof Error ? error.message : "the sandbox exec output was not what the wrapper prints");
      }
      if (body.status !== result.exitCode) throw fault("the sandbox exec exit status does not match its trailer");
      stdout = body.bytes;
    }
    return { exitCode: result.exitCode, stdout, stderr: result.stderr.slice(0, MAX_STDERR_CHARS) };
  };
}

/** The provider error's own `code` when it is a string that is a short identifier, else `undefined`. */
export function providerErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  let code: unknown;
  try {
    code = ownOption(error, "code");
  } catch {
    return undefined; // a getter that throws is not a code
  }
  return typeof code === "string" && PROVIDER_ERROR_CODE.test(code) ? code : undefined;
}

/** The decoded body of the wrapper's output and the exit status in its trailer line, checked against the trailer's byte count; throws when the output was cut or is not what the wrapper prints. */
function readBody(text: string): { readonly bytes: Uint8Array; readonly status: number } {
  const match = /\n#(\d{1,12}) (\d{1,3})\s*$/.exec(text);
  if (match === null) throw new Error("the sandbox exec output was cut: its length trailer is missing");
  const encoded = text.slice(0, match.index).replace(/\s+/g, "");
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) throw new Error("the sandbox exec output was not base64");
  const bytes = new Uint8Array(Buffer.from(encoded, "base64"));
  if (bytes.length !== Number(match[1])) throw new Error("the sandbox exec output was cut: its length does not match the trailer");
  return { bytes, status: Number(match[2]) };
}
