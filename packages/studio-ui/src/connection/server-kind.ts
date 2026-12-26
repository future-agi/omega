// Which server a key card is for: one concern. It loads with the key card's facts (KeyFacts.tsx), not with the page.
// The page asks its public `GET /health` (no key sent): omega serve answers it, omega dev's gate refuses it.

import type { StudioServerKind } from "./gate.js";

/**
 * Which server answered `GET /health`: omega serve answers it without a token, 200 or 503 with its health body
 * (`status` and `worker`, agent-server serve/health.ts); omega dev's gate refuses it (401). Anything else reads as dev.
 */
export function serverFromHealth(status: number, body: unknown): StudioServerKind {
  if (status !== 200 && status !== 503) return "dev";
  if (typeof body !== "object" || body === null) return "dev";
  const fields = body as { readonly status?: unknown; readonly worker?: unknown };
  return typeof fields.status === "string" && typeof fields.worker === "string" ? "serve" : "dev";
}

/** The words a server refused the request with, when it did. */
function refusalOf(status: number, body: unknown): string | undefined {
  if (status !== 401 && status !== 403) return undefined;
  const message = (body as { readonly error?: { readonly message?: unknown } } | null | undefined)?.error?.message;
  return typeof message === "string" ? message : undefined;
}

/** The server behind the page at `baseUrl`, from its health answer, with the words of a refusal; one that cannot be read is dev. */
export async function readServer(baseUrl: string): Promise<{ readonly server: StudioServerKind; readonly refusal?: string | undefined }> {
  try {
    const response = await fetch(`${baseUrl}/health`, { method: "GET", cache: "no-store" });
    const body = await response.json().catch(() => undefined) as unknown;
    return { server: serverFromHealth(response.status, body), refusal: refusalOf(response.status, body) };
  } catch { return { server: "dev" }; }
}
