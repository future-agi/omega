// `omega-embed/1`: how a host page (Future AGI) frames the Studio page `omega dev` serves and hands it this
// start's key, one concern. The child (Studio) posts `embed.hello`; the parent accepts it only from its own
// frame's window and the expected origin, answers `embed.key` with an exact targetOrigin and drops its copy.
// The child accepts a key, a route or a theme only from its parent window on an origin `omega dev` was told to
// trust (the page's `studio-embedders` meta). The key never travels in a URL.
//
// Browser-safe: no Node or core imports. `OMEGA_EMBED_PROTOCOL_FIXTURE` is the shared shape fixture; the host
// keeps a byte-identical copy of `openapi/omega-embed-1.json` (a test pins the two together).

import { isStudioToken } from "./auth.js";

export const OMEGA_EMBED_PROTOCOL = "omega-embed/1" as const;
/** `?embed=1` on the page URL: the page is framed by a host and takes its key over postMessage. */
export const STUDIO_EMBED_QUERY_KEY = "embed" as const;
/** The `<meta name>` that lists, space-separated, the origins allowed to frame this page. */
export const STUDIO_EMBEDDERS_META = "studio-embedders" as const;

export type EmbedThemeMode = "light" | "dark";
export type EmbedGateState = "needs-key" | "refused" | "ready";
export const EMBED_GATE_STATES: readonly EmbedGateState[] = ["needs-key", "refused", "ready"];

/** Child to parent. */
export interface EmbedHello { readonly type: "embed.hello"; readonly protocol: typeof OMEGA_EMBED_PROTOCOL }
export interface EmbedRoute { readonly type: "embed.route"; readonly path: string }
export interface EmbedOpen { readonly type: "embed.open"; readonly href: string }
export interface EmbedGate { readonly type: "embed.gate"; readonly state: EmbedGateState }
export type EmbedChildMessage = EmbedHello | EmbedRoute | EmbedOpen | EmbedGate;

/** Parent to child. */
export interface EmbedKey { readonly type: "embed.key"; readonly token: string }
export interface EmbedNavigate { readonly type: "embed.navigate"; readonly path: string }
export interface EmbedTheme { readonly type: "embed.theme"; readonly mode: EmbedThemeMode }
export type EmbedParentMessage = EmbedKey | EmbedNavigate | EmbedTheme;

const MAX_PATH = 2048;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
/** A child route: the page's hash without `#`, starting with one `/` (never `//`), no whitespace or `#`. */
const isRoutePath = (value: unknown): value is string =>
  typeof value === "string" && /^\/(?!\/)/.test(value) && value.length <= MAX_PATH && !/[\s#\\]/.test(value);

/** A message a parent sent, or undefined when it is not exactly one of the three parent messages. */
export function parseEmbedParentMessage(data: unknown): EmbedParentMessage | undefined {
  const message = record(data);
  switch (message?.type) {
    case "embed.key": return isStudioToken(message.token) ? { type: "embed.key", token: message.token } : undefined;
    case "embed.navigate": return isRoutePath(message.path) ? { type: "embed.navigate", path: message.path } : undefined;
    case "embed.theme": return message.mode === "light" || message.mode === "dark" ? { type: "embed.theme", mode: message.mode } : undefined;
    default: return undefined;
  }
}

/** A message a child sent, or undefined when it is not exactly one of the four child messages. */
export function parseEmbedChildMessage(data: unknown): EmbedChildMessage | undefined {
  const message = record(data);
  switch (message?.type) {
    case "embed.hello": return message.protocol === OMEGA_EMBED_PROTOCOL ? { type: "embed.hello", protocol: OMEGA_EMBED_PROTOCOL } : undefined;
    case "embed.route": return isRoutePath(message.path) ? { type: "embed.route", path: message.path } : undefined;
    case "embed.open": return typeof message.href === "string" && message.href.length <= MAX_PATH ? { type: "embed.open", href: message.href } : undefined;
    case "embed.gate": return (EMBED_GATE_STATES as readonly unknown[]).includes(message.state)
      ? { type: "embed.gate", state: message.state as EmbedGateState } : undefined;
    default: return undefined;
  }
}

/** The origins a `studio-embedders` meta value lists (space-separated); anything that is not an origin is dropped. */
export function parseStudioEmbedders(content: string | null | undefined): readonly string[] {
  const origins = new Set<string>();
  for (const item of (content ?? "").split(/\s+/)) {
    if (item === "") continue;
    try {
      const url = new URL(item);
      if ((url.protocol === "http:" || url.protocol === "https:") && url.origin === item.toLowerCase().replace(/\/$/, "")) origins.add(url.origin);
    } catch { /* not an origin */ }
  }
  return [...origins];
}

/** One example of every message, by direction: the fixture the host's copy must match byte for byte. */
export const OMEGA_EMBED_PROTOCOL_FIXTURE = {
  protocol: OMEGA_EMBED_PROTOCOL,
  embedQuery: `${STUDIO_EMBED_QUERY_KEY}=1`,
  embeddersMeta: STUDIO_EMBEDDERS_META,
  connectFragment: "#connect=<studio url>&t=<token>",
  childToParent: [
    { type: "embed.hello", protocol: OMEGA_EMBED_PROTOCOL },
    { type: "embed.route", path: "/e/router?run=run_1" },
    { type: "embed.open", href: "https://app.futureagi.com/dashboard/studio" },
    { type: "embed.gate", state: "needs-key" },
    { type: "embed.gate", state: "refused" },
    { type: "embed.gate", state: "ready" }
  ],
  parentToChild: [
    { type: "embed.key", token: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" },
    { type: "embed.navigate", path: "/e/router" },
    { type: "embed.theme", mode: "light" },
    { type: "embed.theme", mode: "dark" }
  ]
} as const;

/** The fixture as the committed JSON file holds it. */
export function omegaEmbedProtocolFixtureJson(): string {
  return `${JSON.stringify(OMEGA_EMBED_PROTOCOL_FIXTURE, null, 2)}\n`;
}
