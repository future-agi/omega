/**
 * The switches that keep Chromium from making requests of its own while it holds an origin policy: component and extension update checks,
 * Safe Browsing list updates and its phishing detection, domain reliability and metrics reporting, hyperlink-audit pings, sync, and every other
 * background networking service. With them on, a policy refuses (and the provider reports) traffic no page asked for; with them off that
 * traffic is not expected, and the host allowlist in `isChromiumServiceOrigin` is only a fallback that suppresses the report.
 */
export const CHROMIUM_BACKGROUND_NETWORKING_OFF: readonly string[] = [
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-component-extensions-with-background-pages",
  "--safebrowsing-disable-auto-update",
  "--disable-client-side-phishing-detection",
  "--disable-domain-reliability",
  "--disable-sync",
  "--no-pings",
  "--metrics-recording-only",
  "--disable-breakpad",
  "--no-default-browser-check"
];

/** `args` with the background networking switches added (before a bare `--`, which ends the switches); switches already present are not repeated. */
export function withBackgroundNetworkingOff(args: readonly string[] | undefined): string[] {
  const given = args ?? [];
  const missing = CHROMIUM_BACKGROUND_NETWORKING_OFF.filter((flag) => !given.includes(flag));
  const end = given.indexOf("--");
  return end < 0 ? [...given, ...missing] : [...given.slice(0, end), ...missing, ...given.slice(end)];
}
