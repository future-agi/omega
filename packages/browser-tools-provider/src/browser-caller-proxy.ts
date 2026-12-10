/**
 * The proxy a caller configured for a browser the provider launches under an allowed-origin policy, and the launch
 * options that browser gets instead.
 *
 * Such a browser talks only to the provider's loopback egress proxies (`origin-policy-proxy.ts`): one is the
 * context's proxy, for its pages, and one is the browser's own proxy, for the requests the browser makes by itself
 * (Chromium's network-time, Google account and preconnect requests). Together they replace every proxy setting of
 * the browser: the system's settings, a PAC script, auto-detection, a Firefox proxy preference. So the caller's
 * own proxy is read here, and the egress proxies forward the allowed traffic through it (`egress-proxy-upstream.ts`);
 * with no proxy option at all, they read the process's proxy variables instead. A setting that names a proxy the
 * egress proxy cannot forward through exactly throws, so it is never silently dropped. The launch options also keep
 * WebRTC on proxied connections (`webrtc-boundary.ts`), and an `ignoreDefaultArgs` that would drop either throws.
 */
import type { BrowserContextOptions, LaunchOptions } from "playwright";

import { chromiumSwitches } from "./chromium-command-line.js";
import type { BrowserEgressUpstreamProxy } from "./egress-proxy-upstream.js";
import {
  CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH,
  CHROMIUM_WEBRTC_ARGUMENTS,
  CHROMIUM_WEBRTC_POLICY_SWITCH,
  FIREFOX_WEBRTC_PROXY_ONLY_PREF
} from "./webrtc-boundary.js";

/** Firefox `network.proxy.type` values that name a proxy the egress proxy cannot read: manual, PAC, auto-detect. */
const FIREFOX_PROXY_TYPES: Readonly<Record<number, string>> = {
  1: "manual proxy settings",
  2: "a proxy auto-config (PAC) file",
  4: "proxy auto-detection"
};

/** The Chromium switches that set the browser's own proxy; the egress proxy replaces every one of them. */
const CHROMIUM_PROXY_SWITCHES = new Set(["proxy-server", "proxy-bypass-list", "no-proxy-server", "proxy-pac-url", "proxy-auto-detect"]);
/** The Chromium switches that set the WebRTC IP handling policy (each binary reads one); the boundary's replace them. */
const CHROMIUM_WEBRTC_SWITCHES = new Set([CHROMIUM_WEBRTC_POLICY_SWITCH, CHROMIUM_FORCE_WEBRTC_POLICY_SWITCH]);

/**
 * The arguments that set the proxy of Playwright's WebKit (the ones Playwright itself passes for `proxy`, on macOS,
 * Linux and Windows). WebKit applies them after Playwright's own, so one would take the browser off its egress proxy.
 */
const WEBKIT_PROXY_ARGUMENTS = /^--(proxy|proxy-bypass-list|ignore-host|curl-proxy|curl-noproxy)(=|$)/u;

type BrowserEngine = "chromium" | "firefox" | "webkit";

/**
 * Why `launchOptions.ignoreDefaultArgs` cannot be used with an allowed-origin policy, or undefined when it can.
 * Playwright passes the browser's own egress proxy as default arguments (Chromium's `--proxy-server=` and
 * `--proxy-bypass-list=`) and the caller's `args` after them, the WebRTC policy switches included, and Firefox's
 * preferences in the profile it names with `-profile`. `true` drops every default argument; a list drops each
 * argument equal to one of its entries. So `true` throws, and so does a list naming a Chromium proxy or WebRTC
 * policy switch, or Firefox's `-profile`: the browser would otherwise leave its egress proxy or its WebRTC policy
 * without a word.
 */
export function ignoreDefaultArgsRefusal(engine: BrowserEngine, launchOptions: LaunchOptions): string | undefined {
  const ignored = launchOptions.ignoreDefaultArgs;
  if (ignored === undefined || ignored === false) return undefined;
  if (ignored === true) {
    return (
      "allowedOrigins cannot hold with launchOptions.ignoreDefaultArgs: true, which drops the arguments that put the " +
      "browser behind its egress proxy and keep its WebRTC on proxied connections; list the arguments to drop instead."
    );
  }
  const named = ignored.find((argument) => {
    if (engine === "firefox") return /^--?profile(=|$)/u.test(argument);
    if (engine !== "chromium") return false;
    const parsed = chromiumSwitches([argument])[0];
    return parsed !== undefined && (CHROMIUM_PROXY_SWITCHES.has(parsed.name) || CHROMIUM_WEBRTC_SWITCHES.has(parsed.name));
  });
  if (named === undefined) return undefined;
  return (
    `allowedOrigins cannot hold with ${named.split("=")[0]} in launchOptions.ignoreDefaultArgs: the browser would ` +
    "leave its egress proxy or its WebRTC policy. Remove it from the list."
  );
}

/**
 * What the caller asked for: a proxy, no proxy at all (`--no-proxy-server`, an empty `--proxy-server=`, `direct://`,
 * a Firefox `network.proxy.type` of 0), or nothing, in which case the proxy variables of the provider's process
 * apply (`environmentEgressProxies`).
 */
export type CallerProxySetting =
  | { readonly kind: "proxy"; readonly proxy: BrowserEgressUpstreamProxy }
  | { readonly kind: "direct" }
  | { readonly kind: "unset" };

const DIRECT: CallerProxySetting = { kind: "direct" };
const UNSET: CallerProxySetting = { kind: "unset" };

/**
 * `contextOptions.proxy` first: a context's proxy overrides the browser's for that context. Then, in Chromium, the
 * proxy Chromium itself would use, read from `launchOptions.proxy` (which Playwright passes as `--proxy-server=`
 * and `--proxy-bypass-list=` before the caller's `args`) and the `args`, the last of each switch winning, in
 * Chromium's order: `--no-proxy-server` (no proxy); then `--proxy-pac-url=` or `--proxy-auto-detect`, which throw,
 * since the egress proxy cannot run a PAC script; then `--proxy-server=` with `--proxy-bypass-list=`. A per-scheme
 * `--proxy-server` list throws too. In Firefox and WebKit, `launchOptions.proxy`; without one, a Firefox
 * `network.proxy.type` of 1, 2 or 4 in `firefoxUserPrefs` throws, and 0 means no proxy. In WebKit, a proxy
 * argument in `args` (`--proxy=` and its relatives) throws whatever else is set.
 */
export function callerProxySetting(
  engine: BrowserEngine,
  contextOptions: BrowserContextOptions,
  launchOptions: LaunchOptions
): CallerProxySetting {
  if (engine === "webkit") {
    const argument = (launchOptions.args ?? []).find((candidate) => WEBKIT_PROXY_ARGUMENTS.test(candidate));
    if (argument !== undefined) {
      throw new Error(
        `allowedOrigins cannot forward through a WebKit ${argument.split("=")[0]} argument in launchOptions.args; pass launchOptions.proxy.`
      );
    }
  }
  if (contextOptions.proxy !== undefined) return { kind: "proxy", proxy: contextOptions.proxy };
  const launched = launchOptions.proxy;
  if (engine === "chromium") return chromiumCallerProxy(launched, launchOptions.args ?? []);
  if (launched !== undefined) return { kind: "proxy", proxy: launched };
  if (engine === "firefox") {
    const type = launchOptions.firefoxUserPrefs?.["network.proxy.type"];
    const named = typeof type === "number" ? FIREFOX_PROXY_TYPES[type] : undefined;
    if (named !== undefined) {
      throw new Error(
        `allowedOrigins cannot forward through ${named} set in firefoxUserPrefs (network.proxy.type ${type}); pass launchOptions.proxy.`
      );
    }
    if (type === 0) return DIRECT;
  }
  return UNSET;
}

/** The caller's proxy, or undefined for no proxy or no setting (`callerProxySetting` tells the two apart). */
export function callerBrowserProxy(
  engine: BrowserEngine,
  contextOptions: BrowserContextOptions,
  launchOptions: LaunchOptions
): BrowserEgressUpstreamProxy | undefined {
  const setting = callerProxySetting(engine, contextOptions, launchOptions);
  return setting.kind === "proxy" ? setting.proxy : undefined;
}

function chromiumCallerProxy(launched: LaunchOptions["proxy"], args: readonly string[]): CallerProxySetting {
  const switches = new Map<string, string>();
  for (const parsed of chromiumSwitches(args)) {
    if (parsed !== undefined) switches.set(parsed.name, parsed.value);
  }
  if (switches.has("no-proxy-server")) return DIRECT;
  if (switches.has("proxy-pac-url") || switches.has("proxy-auto-detect")) {
    throw new Error(
      "allowedOrigins cannot forward through a proxy auto-config script or proxy auto-detection (--proxy-pac-url, --proxy-auto-detect); pass launchOptions.proxy."
    );
  }
  const listed = switches.get("proxy-bypass-list")?.split(";").join(",");
  const server = switches.get("proxy-server");
  if (server === undefined) {
    if (launched === undefined) return UNSET;
    return { kind: "proxy", proxy: listed === undefined ? launched : { ...launched, bypass: listed } };
  }
  // Chromium reads an empty --proxy-server= or direct:// as no proxy.
  if (server === "" || server.toLowerCase() === "direct://") return DIRECT;
  if (server.includes("=") || server.includes(";")) {
    throw new Error("allowedOrigins cannot forward through a per-scheme --proxy-server list; pass launchOptions.proxy.");
  }
  const bypass = listed ?? launched?.bypass;
  return { kind: "proxy", proxy: { server, ...(bypass !== undefined ? { bypass } : {}) } };
}

/**
 * The launch options of a browser started under an allowed-origin policy: `browserEgress` is the browser's own
 * proxy, in place of the caller's `launchOptions.proxy` (the egress proxies forward through that one instead). In
 * Chromium the caller's proxy switches and WebRTC policy switch are also removed from `args`, since Playwright puts
 * them after its own `--proxy-server=` and Chromium would apply the last one, or `--no-proxy-server` over any; then
 * `--webrtc-ip-handling-policy=disable_non_proxied_udp` and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp`
 * are added (the full Chromium reads the first, the headless shell the second). In Firefox,
 * `media.peerconnection.ice.proxy_only` is set over the caller's `firefoxUserPrefs`.
 */
export function boundaryLaunchOptions(
  engine: BrowserEngine,
  launchOptions: LaunchOptions,
  browserEgress: NonNullable<LaunchOptions["proxy"]>
): LaunchOptions {
  if (engine === "firefox") {
    return {
      ...launchOptions,
      // Caller prefs cannot turn loopback back into a direct connection, exempt hosts from the proxy, or let Firefox
      // connect directly when the proxy does not answer.
      firefoxUserPrefs: { ...launchOptions.firefoxUserPrefs, [FIREFOX_WEBRTC_PROXY_ONLY_PREF]: true, "network.proxy.allow_hijacking_localhost": true, "network.proxy.no_proxies_on": "", "network.proxy.failover_direct": false, "network.proxy.allow_bypass": false },
      proxy: browserEgress
    };
  }
  if (engine !== "chromium") return { ...launchOptions, proxy: browserEgress };
  const args = launchOptions.args ?? [];
  const switches = chromiumSwitches(args);
  const kept = args.filter((_, index) => {
    const parsed = switches[index];
    return parsed === undefined || (!CHROMIUM_PROXY_SWITCHES.has(parsed.name) && !CHROMIUM_WEBRTC_SWITCHES.has(parsed.name));
  });
  // A bare `--` ends Chromium's switches, so the policy goes before it.
  const end = kept.indexOf("--");
  const withPolicy = end < 0 ? [...kept, ...CHROMIUM_WEBRTC_ARGUMENTS] : [...kept.slice(0, end), ...CHROMIUM_WEBRTC_ARGUMENTS, ...kept.slice(end)];
  return { ...launchOptions, args: withPolicy, proxy: browserEgress };
}
