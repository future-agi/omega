import { ownField, regExpTest } from "./own-fields.js";

/** Absence permits the disk route; a present but malformed value must never silently fall back. */
export function environmentCredential(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = ownField(env, name);
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || regExpTest(/[\s\u0000-\u001f\u007f]/, value)) {
    throw new Error(`${name} must contain one non-empty credential without whitespace or control characters.`);
  }
  return value;
}

/** An explicit HTTP(S) origin; reject spellings that URL would silently repair or discard. */
export function credentialOriginUrl(raw: string, allowPath = false): URL {
  const invalid = () => new Error("Credential server URL must be an unambiguous HTTP(S) origin without credentials, query or fragment.");
  if (!regExpTest(/^https?:\/\/[^/]/i, raw) || regExpTest(/[\\\s\u0000-\u001f\u007f]/, raw) || raw.includes("?") || raw.includes("#")) throw invalid();
  const authority = raw.slice(raw.indexOf("://") + 3).split("/")[0]!;
  if (authority.includes("@") || authority.includes("%") || authority.endsWith(":")) throw invalid();
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw invalid(); }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.hostname === "" || parsed.origin === "null" ||
    parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "" ||
    (!allowPath && parsed.pathname !== "/")) throw invalid();
  return parsed;
}
