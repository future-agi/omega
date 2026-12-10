// Which pages may frame `omega dev`'s Studio page, and which Future AGI link it prints: one concern. Nothing
// may frame Studio by default. It trusts, in this order: each `--embed-origin`, then the Future AGI app: the
// origin of FI_APP_URL when set, else https://app.futureagi.com when FI_API_KEY and FI_SECRET_KEY are both set
// (D10). Only omega dev's own environment counts, never a project's env file. Loopback hosts such as
// http://localhost:3031 are never trusted unless named. The printed link opens a Future AGI app's Studio page
// (FI_APP_URL when set, else the first --embed-origin, else app.futureagi.com), which frames this server and
// hands the page its key over omega-embed/1.

import { normalizeStudioOrigin } from "@omega/studio";

/** The hosted Future AGI app, trusted only when this machine holds Future AGI keys. */
export const FUTURE_AGI_APP_ORIGIN = "https://app.futureagi.com";

export interface StudioEmbedTrust {
  /** Every origin that may frame the page, normalized, flags first. */
  readonly embedOrigins: readonly string[];
  /** The Future AGI app origin the printed link opens, when one is configured. */
  readonly platformOrigin: string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;

/** The Future AGI app origin omega dev's environment names, if any (throws when FI_APP_URL is not a URL). */
export function futureAgiAppOrigin(env: Env): string | undefined {
  const configured = env.FI_APP_URL?.trim();
  if (configured !== undefined && configured !== "") {
    let url: URL;
    try { url = new URL(configured); } catch { throw new Error(`FI_APP_URL ${JSON.stringify(configured)} is not a URL (e.g. https://app.futureagi.com)`); }
    return normalizeStudioOrigin(url.origin);
  }
  const keys = [env.FI_API_KEY, env.FI_SECRET_KEY].every((value) => value !== undefined && value.trim() !== "");
  return keys ? FUTURE_AGI_APP_ORIGIN : undefined;
}

/** The framing origins and the link's origin for `--embed-origin` values (already normalized) and the environment. */
export function resolveStudioEmbedTrust(flagOrigins: readonly string[], env: Env): StudioEmbedTrust {
  const app = futureAgiAppOrigin(env);
  const embedOrigins = [...new Set([...flagOrigins, ...(app === undefined ? [] : [app])])];
  const named = env.FI_APP_URL?.trim() ? app : undefined;
  return { embedOrigins, platformOrigin: named ?? flagOrigins[0] ?? app };
}
