import { extractTypeScript } from "./extract.mjs";

export const language = "typescript";

/** Driver contract: `extract({ repoRoot, packages?, out, check, commit? })` -> `{ language, shards, stats }`. */
export async function extract({ repoRoot, packages, packageDirs, source, commit }) {
  const result = extractTypeScript({ repoRoot, packages, packageDirs, source, commit });
  return { language, ...result };
}
