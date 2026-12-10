import { existsSync } from "node:fs";
import path from "node:path";
import { extract as extractCli } from "./extract.mjs";

export const language = "cli";

/** The CLI shards are read from the built `omega` binary: a missing build is an error, never a skip. */
export function availability({ repoRoot }) {
  if (!existsSync(path.join(repoRoot, "packages", "cli", "package.json"))) return { notApplicable: "this repository has no packages/cli" };
  if (!existsSync(path.join(repoRoot, "packages", "cli", "dist", "index.js"))) return { error: "packages/cli/dist/index.js is missing: run pnpm build first" };
  return { ok: true };
}

/** Driver contract: `extract({ repoRoot, packages?, commit? })` -> `{ language, shards, stats }`. The driver writes the shards. */
export async function extract({ repoRoot, packages, commit }) {
  const result = await extractCli({ repoRoot, packages, commit });
  return { language, shards: result.shards, stats: { ...result.coverage, flagMentions: result.flagMentions, unattachedFlags: result.unparsed.length } };
}
