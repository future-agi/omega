import { coverage } from "../cli/shard-io.mjs";
import { extract as extractPython } from "./extract.mjs";

export const language = "python";

/** The driver has no in-repository Python distribution to index. Use extract.mjs --config for external inputs. */
export function availability() {
  return { notApplicable: "this repository ships no Python distribution" };
}

/** Driver contract: `extract({ repoRoot, packages?, commit? })` -> `{ language, shards, stats }`. The driver writes the shards. */
export async function extract({ repoRoot, packages, commit }) {
  const { shards } = await extractPython({ repoRoot, packages, commit });
  return { language, shards, stats: Object.fromEntries(shards.map((s) => [s.package.slug, coverage(s)])) };
}
