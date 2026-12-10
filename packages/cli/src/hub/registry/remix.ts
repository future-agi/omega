/**
 * `omega hub new <id> --from hub:publisher/name[@version]`: remix an approved version (SPEC §6.3).
 *
 * The version is fetched and verified exactly as `add` does (blocklist first, then the bundle's
 * SHA-256 and digest) and the new entry is written from the verified copy with:
 *   - `remix_of: "publisher/name@version"`, the reference the registry checks (rules U5 and U6);
 *   - `version: "1.0.0"`;
 *   - a `disclosure` whose five parts start from the text the maintainer confirmed for that version,
 *     and whose `summary` starts "Derived from publisher/name." followed by a placeholder that
 *     `omega hub publish` refuses until it is rewritten.
 * A removed, blocklisted or yanked version cannot be remixed. Nothing is uploaded; `omega hub
 * publish <folder>` sends the remix for review.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DISCLOSURE_PARTS, ID, PLACEHOLDER_AUTHOR, REMIX_SUMMARY_PLACEHOLDER, remixFiles, todayUtc } from "@omega/hub";
import { BlockGate, fetchIntoCache, type RegistryFetchIo } from "./install.js";
import { formatRef, type HubRef } from "./refs.js";

export interface RegistryRemixOptions {
  readonly author?: string;
  /** The folder the remix goes in: `<dir>/<id>`. */
  readonly dir: string;
  /** Where the command runs, for the path it prints. */
  readonly cwd: string;
  readonly today?: string;
}

export async function registryRemix(id: string, ref: HubRef, options: RegistryRemixOptions, io: RegistryFetchIo): Promise<number> {
  const { out } = io;
  if (!ID.test(id)) {
    out(`"${maskEchoedValue(id)}" is not a hub id: 3-40 lowercase letters, digits and hyphens, starting with a letter.\n`);
    return 2;
  }
  const target = path.join(options.dir, id);
  if (existsSync(target) && readdirSync(target).length > 0) {
    out(`${target} already exists. Pick another id.\n`);
    return 1;
  }
  const action = "Nothing was written.";
  const fetched = await fetchIntoCache(ref, io, { action, gate: new BlockGate(out, { allowRemoved: false, action, going: "remixing it", noOverride: true }) });
  if (typeof fetched === "number") return fetched;
  const { resolved, copy } = fetched;
  if (resolved.meta.status !== "approved") {
    out(`${formatRef(resolved.ref)} is ${resolved.meta.status}, and only an approved version can be remixed. ${action}\n`);
    return 1;
  }
  const remixOf = `${resolved.ref.publisher}/${resolved.ref.name}@${resolved.ref.version}`;
  const confirmed = resolved.meta.disclosure as Record<string, string> | null;
  const disclosure: Record<string, string> = { summary: `Derived from ${resolved.ref.publisher}/${resolved.ref.name}. ${REMIX_SUMMARY_PLACEHOLDER}` };
  // Preserve confirmed text verbatim, including 1200-character network/files/credentials details.
  // Publish and checkout validation share @omega/hub's per-field limits; never slice to an old cap.
  for (const part of DISCLOSURE_PARTS) disclosure[part] = typeof confirmed?.[part] === "string" ? (confirmed[part] as string) : "None.";
  const author = options.author ?? PLACEHOLDER_AUTHOR;
  let files: { rel: string; content: string | Buffer }[]; // copied files are Buffers, written unchanged
  try {
    files = remixFiles(copy.entryDir, { id, author, added: options.today ?? todayUtc(), remixOf, fields: { version: "1.0.0", disclosure } });
  } catch (error) {
    out(`${maskCaughtErrorText(error, error instanceof Error ? error.message : String(error))}\n`);
    return 1;
  }
  for (const file of files) {
    const to = path.join(target, file.rel);
    mkdirSync(path.dirname(to), { recursive: true });
    writeFileSync(to, file.content);
  }
  out(`Wrote ${files.length} files to ${target}: a remix of ${formatRef(resolved.ref)} (verified copy), with remix_of "${remixOf}".\n`);
  out("Next:\n");
  if (author === PLACEHOLDER_AUTHOR) out(`  set author.github in ${path.join(target, "omega.hub.json")} to your GitHub handle\n`);
  out(`  replace "${REMIX_SUMMARY_PLACEHOLDER}" in disclosure.summary with what your remix does differently, and check the other disclosure parts against your code\n`);
  out(`  make it materially different from ${resolved.ref.publisher}/${resolved.ref.name} (a different job, kind or capability); a small fix goes to its publisher instead\n`);
  out(`  omega hub publish ${path.relative(options.cwd, target) || "."}\n`);
  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedValue } from "../../environment-variable-name.js";
