import { readFileSync, statSync } from "node:fs";
import type { ServiceAccount } from "@omega/core";

/**
 * Resolve Google Vertex AI service-account material for the chat backend.
 *
 * `GOOGLE_APPLICATION_CREDENTIALS` conventionally names an absolute path to a service-account JSON
 * key file (this is also what `model-resolver.ts`'s `loadServiceAccount` reads for the harness). This
 * module accepts that same convention, plus the raw JSON content directly (useful for
 * `<omega home>/vertex.key`, which — like every other vendor's key file — holds the credential
 * material itself rather than a path to it).
 *
 * Unlike `model-resolver.ts`'s loader, every failure here carries a REASON: the chat startup path
 * has to tell an operator exactly what is wrong (unset var, unreadable file, malformed JSON, missing
 * fields) instead of silently omitting a tier, which is the right behavior for a harness fallback
 * chain but the wrong one for an interactive product's error message.
 */
export type VertexServiceAccountResolution =
  | {
      readonly ok: true;
      readonly serviceAccount: ServiceAccount;
      /** From the key's own `project_id`, when present — the fallback when `GOOGLE_CLOUD_PROJECT` is unset. */
      readonly projectId: string | undefined;
    }
  | { readonly ok: false; readonly reason: string };

/** Resolve service-account material from a Connect credential secret (a path, or raw JSON). */
export function resolveVertexServiceAccount(raw: string): VertexServiceAccountResolution {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "is empty." };
  }
  const text = trimmed.startsWith("{") ? readInlineJson(trimmed) : readPathJson(trimmed);
  if (!text.ok) {
    return text;
  }
  return parseServiceAccountJson(text.json, trimmed);
}

type JsonRead = { readonly ok: true; readonly json: unknown } | { readonly ok: false; readonly reason: string };

function readInlineJson(raw: string): JsonRead {
  try {
    return { ok: true, json: JSON.parse(raw) };
  } catch {
    return { ok: false, reason: "could not be parsed as JSON." };
  }
}

function readPathJson(candidatePath: string): JsonRead {
  if (!candidatePath.startsWith("/")) {
    return { ok: false, reason: `${vertexCredentialValueLabel(candidatePath)} is neither JSON nor an absolute file path.` };
  }
  let isFile: boolean;
  try {
    isFile = statSync(candidatePath).isFile();
  } catch {
    return { ok: false, reason: `no file exists at "${candidatePath}".` };
  }
  if (!isFile) {
    return { ok: false, reason: `"${candidatePath}" is not a file.` };
  }
  try {
    return { ok: true, json: JSON.parse(readFileSync(candidatePath, "utf8")) };
  } catch {
    return { ok: false, reason: `"${candidatePath}" could not be parsed as JSON.` };
  }
}

function parseServiceAccountJson(json: unknown, sourceLabel: string): VertexServiceAccountResolution {
  if (typeof json !== "object" || json === null) {
    return { ok: false, reason: `"${sourceLabel}" is not a JSON object.` };
  }
  const record = json as Record<string, unknown>;
  const clientEmail = record.client_email;
  const privateKey = record.private_key;
  if (
    typeof clientEmail !== "string" || clientEmail.length === 0 ||
    typeof privateKey !== "string" || privateKey.length === 0
  ) {
    return {
      ok: false,
      reason: "is missing client_email/private_key — not a valid Google service-account key."
    };
  }
  const tokenUri = typeof record.token_uri === "string" ? record.token_uri : undefined;
  // Passed on so core masks the key's id in a refused token exchange (vertex-auth.ts vertexTokenErrorBody).
  const keyId = typeof record.private_key_id === "string" && record.private_key_id.length > 0 ? record.private_key_id : undefined;
  const projectId = typeof record.project_id === "string" && record.project_id.length > 0
    ? record.project_id
    : undefined;
  return {
    ok: true,
    serviceAccount: {
      client_email: clientEmail,
      private_key: privateKey,
      ...(tokenUri !== undefined ? { token_uri: tokenUri } : {}),
      ...(keyId !== undefined ? { private_key_id: keyId } : {})
    },
    projectId
  };
}

/**
 * How a credential variable's value is named in a message. An absolute path on one line is quoted as it is, as the
 * path refusals quote it. Any other value is quoted only when it reads as a relative path (no line break, quote, brace,
 * bracket or PEM marker). Inline key JSON or a pasted key is named without its text, so a refusal cannot print key
 * material such as the key's `private_key_id` or `client_email`.
 */
export function vertexCredentialValueLabel(raw: string): string {
  const value = raw.trim();
  if (value.startsWith("/") && !/[\r\n]/u.test(value)) return `"${value}"`;
  return /^[^\r\n"'{}[\]]{1,1024}$/u.test(value) && !value.includes("-----BEGIN") ? `"${value}"` : "a value that is not shown (it looks like key material, not a file path)";
}
