/**
 * @module emit/_rules
 *
 * The instructions for coding agents, read from their one source,
 * `docs/public-docs/_agents/rules.md` (docs spec A4.9; `_` directories never build as
 * pages). llms.txt shows them under "## Instructions for coding agents", and
 * OMEGA-RULES.md opens with them. A helper the emitters share.
 *
 * What is read from the source:
 *   rules        every top-level list item (`- …`, with its indented continuation lines),
 *                comments removed and links rewritten the way a twin's are (emit/_twin.mjs),
 *                relative to the file the rules are written into;
 *   signatures   the names in `<!-- signatures: runAgent, createOmega, … -->`: the calls whose
 *                signatures OMEGA-RULES.md shows (emit/_symbols.mjs finds them).
 *
 * No source file (a fixture repository) means no rules: the outputs leave the section out.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { twinRenderer } from "./_twin.mjs";
import { toLines } from "./_source.mjs";

export const RULES_SOURCE = "docs/public-docs/_agents/rules.md";
const SIGNATURES = /<!--\s*signatures:\s*(.*?)\s*-->/;

/** The rules and the signature names, with links written for `fromPath`; null when there is no source. */
export function agentRules(site, fromPath) {
  let markdown;
  try {
    markdown = readFileSync(path.join(site.repoRoot, RULES_SOURCE), "utf8");
  } catch {
    return null;
  }
  const { twin } = twinRenderer(site);
  const source = { slug: "_agents/rules", sourcePath: RULES_SOURCE, markdown, headings: [] };
  const rules = [];
  let current = null;
  let fence = false;
  for (const line of toLines(twin(source, fromPath))) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    if (/^[-*]\s+/.test(line)) {
      current = [line.replace(/^[-*]\s+/, "- ")];
      rules.push(current);
    } else if (current && /^\s+\S/.test(line)) {
      current.push(line);
    } else {
      current = null;
    }
  }
  const signatures = (SIGNATURES.exec(markdown)?.[1] ?? "")
    .split(/[\s,]+/)
    .map((name) => name.trim())
    .filter(Boolean);
  return { rules: rules.map((lines) => lines.join("\n")), signatures };
}
