import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { RedactedSecret } from "./redacted-secret.js";
import { parseChatGptAccountId } from "./oauth-flow.js";
import type { ConnectCredential } from "./store.js";

/** Non-secret Codex timestamp retained to prevent a copied older auth store from rolling credentials back. */
export const CODEX_LAST_REFRESH_META = "codexLastRefresh";

/**
 * READ-ONLY importers for credentials another CLI already stored. The hard invariant (security
 * review must-have): these readers NEVER write, refresh, or mutate the foreign store — refreshing a
 * rotating token from a third process can revoke the official client's session and log the user out
 * everywhere. Connect reads the token and copies it into Omega's OWN store (`~/.omega/connect.json`);
 * provider startup may repeat that read to synchronize a reused copy, but never writes the foreign
 * store. The captured secret is wrapped in a
 * {@link RedactedSecret} the instant it is read, so it never appears in logs/argv/inspect.
 *
 * Grounded in the verified research (`09-connect-prd.md`/`10-connect-architecture.md`): OpenAI =
 * Codex's `~/.codex/auth.json`. The OpenAI OS-keyring fallback is NOT implemented (the keyring service
 * name is an unconfirmed open question — see the blocked note); we detect that case and tell the user
 * rather than guess.
 *
 * There is no Claude Code reader: Anthropic does not permit third-party
 * developers to collect, store or intermediate Claude.ai credentials, so Omega never reads Claude
 * Code's Keychain item or `~/.claude/.credentials.json`. A Claude subscription is used through Claude
 * Code itself (`omega code-worker chat --provider claude-code`).
 */

export interface ForeignCredentialResult {
  readonly ok: boolean;
  /** The imported credential (ok=true). */
  readonly credential?: ConnectCredential;
  /** Where it came from, for the audit line. */
  readonly origin?: string;
  /** Why it could not be read (ok=false), as a user-facing message. */
  readonly reason?: string;
}

/** Read Codex's `~/.codex/auth.json`, read-only. */
export async function readCodexCredential(options: {
  readonly home?: string;
  readonly authPath?: string;
} = {}): Promise<ForeignCredentialResult> {
  const home = options.home ?? homedir();
  // An explicit home is a caller-controlled isolation boundary. Do not let the ambient process
  // CODEX_HOME silently redirect that probe to another profile.
  const codexHome = options.home === undefined ? process.env.CODEX_HOME?.trim() : undefined;
  const file = options.authPath ?? path.join(codexHome || path.join(home, ".codex"), "auth.json");

  let rawJson: string;
  try {
    rawJson = await readFile(file, "utf8");
  } catch {
    return {
      ok: false,
      reason:
        `No Codex credentials at ${file}. If Codex uses OS-keyring storage ` +
        "(cli_auth_credentials_store=keyring), Omega can't read it yet — run `codex` to refresh the " +
        "file store, or use an OpenAI API key."
    };
  }

  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(rawJson);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { ok: false, reason: "Codex auth.json has an unexpected format." };
    }
    parsed = value as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Codex auth.json is not valid JSON." };
  }

  // Prefer a stored API key (the sanctioned path) when present.
  const apiKey = nonEmptyString(parsed.OPENAI_API_KEY);
  if (apiKey !== undefined) {
    return {
      ok: true,
      origin: file,
      credential: {
        vendor: "openai",
        authMode: "apiKey",
        secret: new RedactedSecret(apiKey, "openai-apiKey"),
        source: "reuse"
      }
    };
  }

  // A ChatGPT-subscription token: import as an oauth credential for the Codex-compatible backend.
  // It targets chatgpt.com/backend-api/codex, not api.openai.com/v1; that is deliberately confined
  // to connect/backend.ts so this reader stays read-only and only copies the credential into Omega's
  // own store. The account id is non-secret and is required as the chatgpt-account-id request header.
  const tokens = recordValue(parsed.tokens);
  const accessToken = nonEmptyString(tokens?.access_token);
  if ((parsed.auth_mode === "chatgpt" || parsed.auth_mode === "chatgptAuthTokens") && accessToken !== undefined) {
    const refreshToken = nonEmptyString(tokens?.refresh_token);
    const accountId = nonEmptyString(tokens?.account_id)?.trim()
      || parseChatGptAccountId(nonEmptyString(tokens?.id_token));
    if (!accountId) {
      return { ok: false, reason: "Codex auth.json has a ChatGPT token but no account binding." };
    }
    const lastRefresh = validTimestamp(parsed.last_refresh);
    const meta = {
      chatgptAccountId: accountId,
      ...(lastRefresh !== undefined ? { [CODEX_LAST_REFRESH_META]: lastRefresh } : {})
    };
    return {
      ok: true,
      origin: file,
      credential: {
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret(accessToken, "openai-oauth"),
        ...(refreshToken !== undefined ? { refreshToken: new RedactedSecret(refreshToken, "openai-refresh") } : {}),
        source: "reuse",
        meta
      }
    };
  }

  return { ok: false, reason: "Codex auth.json has no usable API key or supported token." };
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function validTimestamp(value: unknown): string | undefined {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : undefined;
}
