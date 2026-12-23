/**
 * Zero-setup provider KEY FILES: `<omega home>/<provider>.key` (also `<provider>-<alias>.key`,
 * e.g. `qwen-dashscope.key` — the alias comes from the vendor profile, so `vendors` and their
 * documented aliases both resolve).
 *
 * Why this exists (live-audited defect, found in a 2026-08-05 live society audit,
 * "Defect 0"): users drop a raw API key into `~/.omega/openrouter.key` / `~/.omega/qwen-dashscope.key`,
 * but no code path read them — chat auth consulted only connect.json and the env var, so a stale
 * stored credential 401'd while a working key sat on disk unread. The two chat auth resolvers
 * (`connect/backend.ts` `resolveConnectBackend`, `providers/resolve-selection.ts` `bindCredential`)
 * now consult these files as a credential source ranked between the env var and the stored apiKey.
 *
 * Discipline:
 *  - The dir is always the credential store's own dir (connect.json / providers.json live there),
 *    so OMEGA_HOME/OMEGA_PROFILE scoping — and test isolation — come for free.
 *  - TRAILING-WHITESPACE TOLERANT: files are commonly written with a trailing newline; the value
 *    is trimmed before use.
 *  - NEVER LOGGED: read failures are swallowed (a missing/unreadable file is just "no key file"),
 *    and the raw string goes straight into a RedactedSecret at the call site. Nothing here, and no
 *    error path, may include the file's content.
 */
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

/** A credential file is a single key; anything larger is not one (defensive cap). */
const MAX_KEY_FILE_BYTES = 16_384;

/** Provider ids and profile aliases are already slugs; the guard keeps a hostile value off the path. */
const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

/** Candidate key-file basenames for a provider, most specific first: `<id>.key`, then `<id>-<alias>.key`. */
export function providerKeyFileNames(
  providerId: string,
  aliases: readonly string[] = []
): readonly string[] {
  if (!SAFE_SEGMENT.test(providerId)) return [];
  return [
    `${providerId}.key`,
    ...aliases.filter((alias) => SAFE_SEGMENT.test(alias)).map((alias) => `${providerId}-${alias}.key`)
  ];
}

/**
 * Read the provider's key file from the credential home dir. Returns the trimmed key, or `undefined`
 * when no candidate exists, is unreadable, is oversized, or trims to empty. Never throws; never logs.
 */
export async function readProviderKeyFile(
  dir: string,
  providerId: string,
  aliases: readonly string[] = []
): Promise<string | undefined> {
  for (const name of providerKeyFileNames(providerId, aliases)) {
    const file = path.join(dir, name);
    try {
      const linfo = await lstat(file);
      if (linfo.isSymbolicLink() || !linfo.isFile() || linfo.size > MAX_KEY_FILE_BYTES) continue;
      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const handle = await open(file, flags);
      try {
        const finfo = await handle.stat();
        if (!finfo.isFile() || finfo.size > MAX_KEY_FILE_BYTES) continue;
        const key = (await handle.readFile({ encoding: "utf8" })).trim();
        if (key.length > 0) return key;
      } finally {
        await handle.close();
      }
    } catch {
      // Absent or unreadable candidate → try the next name. The error may carry the path but never
      // the secret, and it must not fail a resolution that has other credential sources left.
    }
  }
  return undefined;
}

/** The key files of a provider in `dir` that hold a key, the one in use first. Their paths only, never what is in them. */
export async function providerKeyFiles(
  dir: string,
  providerId: string,
  aliases: readonly string[] = []
): Promise<readonly string[]> {
  const found: string[] = [];
  for (const name of providerKeyFileNames(providerId, aliases)) {
    if ((await readProviderKeyFile(dir, name.slice(0, -".key".length))) !== undefined) found.push(path.join(dir, name));
  }
  return found;
}
