/**
 * Slash-command Tab completion for the Ink composer — the discoverability affordance every reference
 * agent (Claude Code, Codex, Gemini CLI, Hermes) ships. Pure + testable: given the current input and the
 * known command names, returns the completed value plus the matching candidates (for a hint row).
 */

export interface SlashCompletion {
  /** The value after completing (unchanged when not a slash prefix or no match). */
  readonly value: string;
  /** The matching command names (for showing a candidate hint when there's more than one). */
  readonly candidates: readonly string[];
}

function longestCommonPrefix(values: readonly string[]): string {
  if (values.length === 0) {
    return "";
  }
  let prefix = values[0]!;
  for (const v of values.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < v.length && prefix[i] === v[i]) {
      i += 1;
    }
    prefix = prefix.slice(0, i);
    if (prefix.length === 0) {
      break;
    }
  }
  return prefix;
}

/**
 * Complete a slash command. Only acts on a single `/token` (no spaces yet). Returns:
 *  - the input unchanged when it isn't a bare slash token, or there are no matches;
 *  - the single match + a trailing space when exactly one command matches;
 *  - the longest common prefix of the matches otherwise (classic shell tab behavior), with candidates.
 */
export function completeSlash(input: string, commands: readonly string[]): SlashCompletion {
  if (!input.startsWith("/") || /\s/.test(input)) {
    return { value: input, candidates: [] };
  }
  const matches = commands.filter((c) => c.startsWith(input));
  if (matches.length === 0) {
    return { value: input, candidates: [] };
  }
  if (matches.length === 1) {
    return { value: `${matches[0]!} `, candidates: [] };
  }
  const lcp = longestCommonPrefix(matches);
  return { value: lcp.length > input.length ? lcp : input, candidates: matches };
}
