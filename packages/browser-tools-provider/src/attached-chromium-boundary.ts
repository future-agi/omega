/**
 * When a Chromium attached over CDP can hold `allowedOrigins`. The provider pauses every request of its pages over
 * CDP, but two kinds of traffic leave a page without a request the pause sees, both over UDP:
 * - WebRTC's STUN and TURN traffic, unless the browser was started with the proxy-only WebRTC policy under both switch
 *   names (`webrtc-boundary.ts`);
 * - a WebTransport session's QUIC packets. `--disable-quic` and `--disable-blink-features=WebTransport` do not stop
 *   them (measured in the full Chromium and the headless shell of Playwright 1.60), but Chromium opens WebTransport only
 *   over a direct connection: when a proxy carries that host's connections, the session fails without a packet. So the
 *   browser must have been started with one fixed proxy for every host, loopback included: `--proxy-server=<proxy>`
 *   and `--proxy-bypass-list=<-loopback>`, and none of `--no-proxy-server`, `--proxy-pac-url` and `--proxy-auto-detect`
 *   (the full Chromium prefers each of them to `--proxy-server` and then connects directly; the headless shell ignores
 *   them, and the provider cannot tell the binaries apart).
 *
 * The switches are read from the browser's own command line (`Browser.getBrowserCommandLine`, which Chromium answers
 * only for a browser started with `--enable-automation`). When it cannot be read, the launch arguments the embedding
 * host vouches for (the provider's `launchArgsAttestation`, for a browser the host started itself) stand in for it;
 * when the command line can be read, it alone decides, so arguments it contradicts are never taken on trust.
 */
import { chromiumSwitches } from "./chromium-command-line.js";
import { CHROMIUM_WEBRTC_ARGUMENTS, chromiumWebRtcProblem } from "./webrtc-boundary.js";

/** The bypass rule that sends loopback hosts through the proxy too (Chromium bypasses them by default). */
export const CHROMIUM_LOOPBACK_BYPASS = "<-loopback>";
/** The proxy switches an attached Chromium under `allowedOrigins` must have been started with. */
export const CHROMIUM_ATTACH_PROXY_ARGUMENTS: readonly string[] = ["--proxy-server=<proxy>", `--proxy-bypass-list=${CHROMIUM_LOOPBACK_BYPASS}`];
/** The switches that make the full Chromium ignore `--proxy-server`, in the order it prefers them. */
const DIRECT_OVERRIDES = ["no-proxy-server", "proxy-pac-url", "proxy-auto-detect"] as const;
/** One http or https proxy (no scheme means http), with no per-scheme, fallback or `direct://` entry. */
const ONE_PROXY = /^(?:https?:\/\/)?[^\s/;,=]+\/?$/iu;

const PREFIX = "allowedOrigins cannot be enforced on this Chromium attached over CDP: ";

/** Why a page's WebTransport could leave a Chromium started with `args` directly, or undefined when it cannot. */
export function chromiumProxyProblem(args: readonly string[]): string | undefined {
  const switches = new Map<string, string>();
  for (const parsed of chromiumSwitches(args)) {
    if (parsed !== undefined) switches.set(parsed.name, parsed.value);
  }
  const problems: string[] = DIRECT_OVERRIDES.filter((name) => switches.has(name)).map((name) => `with --${name}`);
  const server = switches.get("proxy-server");
  if (server === undefined) problems.push("without --proxy-server");
  else if (!ONE_PROXY.test(server.trim())) problems.push("with a --proxy-server that is not one http or https proxy");
  const bypass = switches.get("proxy-bypass-list");
  const rules = bypass?.split(/[,;]/u).map((rule) => rule.trim()).filter((rule) => rule !== "");
  if (rules === undefined || rules.length === 0) problems.push(`without --proxy-bypass-list=${CHROMIUM_LOOPBACK_BYPASS}`);
  else if (rules.length !== 1 || rules[0] !== CHROMIUM_LOOPBACK_BYPASS) problems.push(`with a --proxy-bypass-list other than ${CHROMIUM_LOOPBACK_BYPASS}`);
  if (problems.length === 0) return undefined;
  return (
    `it was started ${problems.join(" and ")}, so a page's WebTransport session could send QUIC over UDP to a host ` +
    "outside allowedOrigins (Chromium opens WebTransport only over a direct connection, and --disable-quic does not " +
    `stop it). Start the browser with ${CHROMIUM_ATTACH_PROXY_ARGUMENTS.join(" and ")}, and without --no-proxy-server, ` +
    "--proxy-pac-url or --proxy-auto-detect."
  );
}

/** What an attached Chromium needs, by switch: the WebRTC policy under both names, then one proxy for every host. */
function boundaryProblem(args: readonly string[]): string | undefined {
  return chromiumWebRtcProblem(args) ?? chromiumProxyProblem(args);
}

/** The refusal of an attached Chromium whose command line could not be read and that no host vouches for. */
export const ATTACHED_CHROMIUM_UNREADABLE_REFUSAL =
  `${PREFIX}its command line could not be read (Browser.getBrowserCommandLine answers only for a browser started with ` +
  "--enable-automation), so the provider cannot check that WebRTC and WebTransport send no UDP outside a proxy. Start " +
  `it with --enable-automation, ${[...CHROMIUM_WEBRTC_ARGUMENTS, ...CHROMIUM_ATTACH_PROXY_ARGUMENTS].join(", ")}; a host ` +
  "that started the browser itself can vouch for its launch arguments instead (launchArgsAttestation).";

/**
 * Why a Chromium attached over CDP cannot hold `allowedOrigins`, or undefined when it can. `commandLine` is what
 * `Browser.getBrowserCommandLine` returned (its first entry is the program), undefined when it could not be read;
 * `attestedArgs` are the launch arguments the embedding host vouches for, if any. A readable command line alone
 * decides; the attested arguments are read only when it is unreadable.
 */
export function attachedChromiumRefusal(commandLine: readonly string[] | undefined, attestedArgs?: readonly string[]): string | undefined {
  if (commandLine !== undefined) {
    const problem = boundaryProblem(commandLine.slice(1));
    return problem === undefined ? undefined : `${PREFIX}${problem}`;
  }
  if (attestedArgs === undefined) return ATTACHED_CHROMIUM_UNREADABLE_REFUSAL;
  const problem = boundaryProblem(attestedArgs);
  if (problem === undefined) return undefined;
  return `${PREFIX}its command line could not be read, and by the launch arguments its host vouches for (launchArgsAttestation) ${problem}`;
}

/**
 * The launch arguments an embedder's `launchArgsAttestation` gives for `endpoint`: only an array of strings counts.
 * A function that throws, or answers anything else, gives none, and the attach needs the browser's command line.
 */
export function attestedLaunchArgs(attestation: ((cdpEndpoint: string) => unknown) | undefined, endpoint: string): readonly string[] | undefined {
  if (attestation === undefined) return undefined;
  let answer: unknown;
  try {
    answer = attestation(endpoint);
  } catch {
    return undefined;
  }
  if (!Array.isArray(answer) || !answer.every((argument) => typeof argument === "string")) return undefined;
  return [...(answer as string[])];
}

/** Thrown by the provider's constructor for a `launchArgsAttestation` that is not a function. */
export const LAUNCH_ARGS_ATTESTATION_TYPE_ERROR =
  "launchArgsAttestation must be a function the embedding host passes to the provider's constructor: (cdpEndpoint) => " +
  "the launch arguments of a browser it started itself, or undefined. A value read from JSON, a tool input or a model's " +
  "output cannot be one.";
