/**
 * network-isolation — an environment-truthful advisory for shell-backed tools when the sandbox has
 * no usable network.
 *
 * WHY THIS EXISTS. Measured on a question-answering lane (batches 1–4): the model sandbox runs with the
 * network disabled by design (`--network none`), but nothing in a failed `curl`/`wget` result SAYS
 * that — the agent sees only "Could not resolve host", reads it as a transient/local fault, and
 * retries rephrased network commands until the budget is gone (two full 1200 s runs burned that way,
 * zero gradeable answers). The failure signature is unambiguous and behavioral: the resolver or the
 * route failed. When it appears, the honest thing the tool result can add is the fact the agent is
 * missing — THIS shell cannot reach the network — plus the routing advice (use the browser/web
 * tools, keep the shell for local computation).
 *
 * DETECTION IS BEHAVIORAL, NOT CONFIGURATIONAL. The notice fires only when a failed command's own
 * output carries a known resolver/connectivity signature — so a shell WITH working network never
 * earns the advisory, and the message never claims isolation the environment does not exhibit.
 * Timeouts are deliberately excluded: a hang has many causes and would false-positive.
 *
 * ADVISORY ONLY, like the browser lane's navigation-repetition notices: an optional, machine-readable
 * `networkIsolation` field on the tool result. Nothing is blocked; a command that genuinely needs to
 * fail this way still runs and its output is returned verbatim.
 */
import type { JsonObject } from "./types.js";

export const OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL = "omega-shell-network-isolation/v1" as const;

export interface ShellNetworkIsolationNotice extends JsonObject {
  readonly protocol: typeof OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL;
  readonly status: "network-unavailable";
  /** The resolver/connectivity signature the command's own output matched. */
  readonly signature: string;
  readonly message: string;
  readonly requiredStrategyChange: string;
}

/**
 * Lowercase-matched substrings of resolver/connectivity failures, as printed by the tools a shell
 * agent actually reaches for: curl ("Could not resolve host"), wget ("unable to resolve host
 * address"), the glibc resolver ("Temporary failure in name resolution", "Name or service not
 * known"), the BSD/macOS resolver ("nodename nor servname provided"), Node ("getaddrinfo
 * ENOTFOUND"/"EAI_AGAIN"), and route-level refusals ("Network is unreachable", "No route to host").
 * Application-level error text that merely mentions a host is not a signature.
 */
export const SHELL_NETWORK_ISOLATION_SIGNATURES: readonly string[] = Object.freeze([
  "could not resolve host",
  "could not resolve hostname",
  "unable to resolve host address",
  "temporary failure in name resolution",
  "name or service not known",
  "nodename nor servname provided",
  "no address associated with hostname",
  "getaddrinfo enotfound",
  "getaddrinfo eai_again",
  "network is unreachable",
  "no route to host",
]);

/**
 * Inspect one finished sandbox command. Returns the advisory when — and only when — the command
 * failed (non-zero exit), did not merely time out, and its output carries a network-isolation
 * signature. `stderr` is checked first (curl/wget/ping report there), `stdout` second (some
 * runtimes print resolver errors on stdout).
 */
export function detectShellNetworkIsolation(result: {
  readonly exitCode: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly timedOut?: boolean;
}): ShellNetworkIsolationNotice | undefined {
  if (result.timedOut === true || result.exitCode === 0) return undefined;
  const haystack = `${result.stderr ?? ""}\n${result.stdout ?? ""}`.toLowerCase();
  const signature = SHELL_NETWORK_ISOLATION_SIGNATURES.find((sig) => haystack.includes(sig));
  if (signature === undefined) return undefined;
  return {
    protocol: OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL,
    status: "network-unavailable",
    signature,
    message:
      `The command failed with a network error ("${signature}"), not an application error: this ` +
      "shell cannot resolve or reach external hosts — the sandbox has no outbound network in this " +
      "environment. Re-running curl/wget/ping with different flags or URLs will keep failing the " +
      "same way and only spends the remaining budget.",
    requiredStrategyChange:
      "Stop issuing network commands in this shell. For anything that needs the web, use a " +
      "browser/web research tool instead (browser_open / browser_snapshot, or web_search / " +
      "web_fetch when your toolkit includes them) and keep the shell for local computation on " +
      "files you already have. If no web-capable tool is available to you, report that the " +
      "environment blocks the network rather than retrying.",
  };
}
