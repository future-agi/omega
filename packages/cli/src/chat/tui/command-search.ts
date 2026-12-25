import type { TuiSlashCommandInfo } from "./slash.js";
import { slashDiscoverySearchText } from "./slash-discovery.js";

/**
 * Ranking for the command palette (Ctrl-P). Pure + testable. TUI-B09 (X19, audit PWR-06: searching "perm"
 * listed /bug, /color and /effort): a match on the command NAME ranks first, in this order, and a match
 * anywhere else ranks below every name match:
 *   1. the name is the query;
 *   2. the name starts with the query (leading `/` optional);
 *   3. a word of the name starts with it (`perm` → /fewer-permission-prompts, `task` → /cancel-task);
 *   4. an alias starts with it;
 *   5. the query's letters appear in order in the name (`mdl` → /model);
 *   6. the sentence the menu shows for it, or its summary, contains it;
 *   7. the command's other metadata contains it (usage, category, keywords, examples).
 * Within a tier the shorter name comes first, then A-Z.
 */
export interface RankedCommand extends TuiSlashCommandInfo {
  readonly score: number;
}

/** True when every char of `query` appears in order in `target`. */
function isSubsequence(query: string, target: string): boolean {
  let qi = 0;
  for (let i = 0; i < target.length && qi < query.length; i += 1) {
    if (target[i] === query[qi]) {
      qi += 1;
    }
  }
  return qi === query.length;
}

/** Tier scores, highest first; the gaps leave room for the in-tier name-length tiebreak below. */
const SEARCH_TIER = { exact: 7000, prefix: 6000, word: 5000, alias: 4000, fuzzy: 3000, summary: 2000, other: 1000 } as const;

function commandSearchTier(q: string, command: TuiSlashCommandInfo): number | undefined {
  const name = command.name.toLowerCase().replace(/^\//, "");
  if (name === q) {
    return SEARCH_TIER.exact;
  }
  if (name.startsWith(q)) {
    return SEARCH_TIER.prefix;
  }
  if (name.split(/[-_]/u).some((word) => word.startsWith(q))) {
    return SEARCH_TIER.word;
  }
  const aliasMatch = (command.aliases ?? [])
    .map((alias) => alias.toLowerCase().replace(/^\//, ""))
    .some((alias) => alias.startsWith(q));
  if (aliasMatch) {
    return SEARCH_TIER.alias;
  }
  if (isSubsequence(q, name)) {
    return SEARCH_TIER.fuzzy;
  }
  if (`${command.menuText ?? ""}\n${command.summary}`.toLowerCase().includes(q)) {
    return SEARCH_TIER.summary;
  }
  return slashDiscoverySearchText(command).includes(q) ? SEARCH_TIER.other : undefined;
}

export function searchCommands(query: string, commands: readonly TuiSlashCommandInfo[], limit = 12): readonly RankedCommand[] {
  const q = query.trim().toLowerCase().replace(/^\//, "");
  // Alias stubs stay matchable through their canonical entry's aliases list; listing the stubs too would
  // fill results with duplicate "alias for X" rows.
  const canonical = commands.filter((c) => c.isAlias !== true);
  if (q.length === 0) {
    return canonical.slice(0, limit).map((c) => ({ ...c, score: 0 }));
  }
  const ranked: RankedCommand[] = [];
  for (const c of canonical) {
    const tier = commandSearchTier(q, c);
    if (tier !== undefined) {
      ranked.push({ ...c, score: tier - Math.min(c.name.length, 999) });
    }
  }
  ranked.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return ranked.slice(0, limit);
}
