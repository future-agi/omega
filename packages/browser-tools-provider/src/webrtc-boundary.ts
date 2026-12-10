/**
 * WebRTC under the `allowedOrigins` boundary. A page's `RTCPeerConnection` sends STUN and TURN traffic over UDP
 * straight from the browser, outside every proxy, so the loopback egress proxies (`origin-policy-proxy.ts`) never
 * see it. With a policy, a browser may therefore use WebRTC only over connections a proxy carries:
 * - a Chromium the provider launches gets both `--webrtc-ip-handling-policy=disable_non_proxied_udp` and
 *   `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`, which turn off every UDP candidate and relay, so
 *   WebRTC uses only TCP connections, and those go through the egress proxy, which refuses an unlisted host as it
 *   refuses any tunnel. Each Chromium binary of Playwright 1.60 honours one name only (measured): the full Chromium
 *   the unprefixed one, the headless shell (`chromium-headless-shell`, which Playwright launches for a headless
 *   browser when no full Chromium is installed or the channel names it) the `--force-` one. With only the other
 *   name, a page still sends STUN over UDP;
 * - a Firefox it launches gets `media.peerconnection.ice.proxy_only`, the same rule in Firefox;
 * - a Chromium attached over CDP must have been started with both switches, because the provider cannot add a switch
 *   to a running browser and cannot tell which binary it is: `attached-chromium-boundary.ts` reads its command line
 *   when it attaches and refuses the policy when either is absent, or when the command line cannot be read and no
 *   embedding host vouches for its launch arguments;
 * - WebKit has no such setting (Playwright's WebKit exposes `RTCPeerConnection` and refuses every WebRTC option on its
 *   command line), so a WebKit launch with a policy is refused.
 */
import { chromiumSwitches } from "./chromium-command-line.js";

/** Chromium's switch for the WebRTC IP handling policy, the name the full Chromium honours. */
export const CHROMIUM_WEBRTC_POLICY_SWITCH = "webrtc-ip-handling-policy";
/** The same policy under the name the headless shell honours (the full Chromium ignores it). */
export const CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH = "force-webrtc-ip-handling-policy";
/** The policy that allows no UDP that a proxy does not carry. */
export const CHROMIUM_WEBRTC_POLICY = "disable_non_proxied_udp";
/** The Chromium arguments a browser under the boundary needs: the policy under both names. */
export const CHROMIUM_WEBRTC_ARGUMENTS: readonly string[] = [CHROMIUM_WEBRTC_POLICY_SWITCH, CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH].map(
  (name) => `--${name}=${CHROMIUM_WEBRTC_POLICY}`
);
const BOTH_ARGUMENTS = CHROMIUM_WEBRTC_ARGUMENTS.join(" and ");
/** Firefox's preference that limits ICE to proxied connections. */
export const FIREFOX_WEBRTC_PROXY_ONLY_PREF = "media.peerconnection.ice.proxy_only";

/** Why a WebKit launch cannot hold `allowedOrigins`. */
export const WEBKIT_WEBRTC_REFUSAL =
  "allowedOrigins cannot be enforced on WebKit: its pages can create an RTCPeerConnection, whose UDP traffic no proxy " +
  "carries, and WebKit has no setting that limits WebRTC to proxied connections. Use Chromium or Firefox.";

/**
 * Why a page's WebRTC could send UDP from a Chromium started with `args` (its switches, without the program), or
 * undefined when it cannot: the last `--webrtc-ip-handling-policy` and the last `--force-webrtc-ip-handling-policy`
 * switch, read as Chromium reads its switches, both say `disable_non_proxied_udp`.
 */
export function chromiumWebRtcProblem(args: readonly string[]): string | undefined {
  const policies = new Map<string, string>();
  for (const parsed of chromiumSwitches(args)) {
    if (parsed?.name === CHROMIUM_WEBRTC_POLICY_SWITCH || parsed?.name === CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH) {
      policies.set(parsed.name, parsed.value);
    }
  }
  const problems = [CHROMIUM_WEBRTC_POLICY_SWITCH, CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH].flatMap((name) => {
    const policy = policies.get(name);
    if (policy === CHROMIUM_WEBRTC_POLICY) return [];
    const wanted = `--${name}=${CHROMIUM_WEBRTC_POLICY}`;
    return [policy === undefined ? `without ${wanted}` : `with --${name}=${policy} instead of ${wanted}`];
  });
  if (problems.length === 0) return undefined;
  return (
    `it was started ${problems.join(" and ")}, so a page's WebRTC could send UDP to a host outside allowedOrigins ` +
    `(the full Chromium honours the first name, the headless shell the --force- one). Start the browser with ${BOTH_ARGUMENTS}.`
  );
}

/**
 * The WebRTC half of the attach check, from a command line as `Browser.getBrowserCommandLine` returns it (its first
 * entry is the program): why it cannot hold `allowedOrigins`, or undefined when its WebRTC policy holds.
 */
export function attachedChromiumWebRtcRefusal(commandLine: readonly string[]): string | undefined {
  const problem = chromiumWebRtcProblem(commandLine.slice(1));
  return problem === undefined ? undefined : `allowedOrigins cannot be enforced on this Chromium attached over CDP: ${problem}`;
}
