/**
 * @module gates/generated-claims
 *
 * A count or a version in prose is a claim, and a typed claim goes stale (A4.10, QA-04; P12
 * "freshness is computed, never typed"). A page states one through a count token,
 *
 *   <!-- n: memory-backends -->30<!-- /n --> backends
 *
 * whose value scripts/docs/claims.json (written by scripts/docs/generators/claims.mjs from the
 * registries) must hold. On GitHub the comments vanish and "30 backends" reads as plain text.
 *
 *   claim-untokenized  outside a token, in prose (not code, not a link target, not a comment):
 *                        - a number followed, within three words, by integrations, providers,
 *                          backends, recipes, families, servers, pages or models;
 *                        - a Node version ("Node 22", "Node.js >= 20");
 *                        - a package version (`@omega/core@0.0.1`, "pnpm 10.12.1").
 *                      The key is the claim, `backends:30`, `node:22`, `pnpm:10.12.1`.
 *   claim-unknown-key  a token whose key claims.json does not have
 *   claim-mismatch     a token whose text is not the value claims.json holds for its key
 *
 * Generated pages are exempt: their generators write their numbers from the same data. When the
 * checked tree has no claims.json, tokens cannot be checked (noted) but untokenized claims still
 * are. Every finding is a warning (A4 rule E13.8).
 */

import { stripInlineCode, stripLinkTargets } from "./_page.mjs";

const NAME = "generated-claims";
export const CLAIMS_FILE = "scripts/docs/claims.json";
export const TOKEN = /<!--\s*n:\s*([\w.@/:-]+)\s*-->(.*?)<!--\s*\/n\s*-->/g;
const NOUNS = "integrations|providers|backends|recipes|families|servers|pages|models";
const COUNT = new RegExp(`(?<![\\w.$#§/-])(\\d{1,3}(?:,\\d{3})+|\\d+)\\+?\\s+(?:[A-Za-z][A-Za-z-]*\\s+){0,3}?(${NOUNS})\\b`, "gi");
const NODE = /\bNode(?:\.js)?\s+(?:v|>=\s*|≥\s*)?(\d+(?:\.\d+)*)/g;
const PACKAGE = /(@omega\/[\w-]+)@(\d+\.\d+\.\d+)|\bpnpm\s+(?:v|@)?(\d+\.\d+(?:\.\d+)?)/gi;
const warn = (key) => ({ key, severity: "warning" });

/** `{ claims }` from claims.json, `{ missing: true }`, or `{ error }`. */
function readClaims(context) {
  const text = context.readText(CLAIMS_FILE);
  if (text === null) return { missing: true };
  try {
    return { claims: JSON.parse(text).claims ?? {} };
  } catch (error) {
    return { error: `${CLAIMS_FILE} is not JSON (${error.message})` };
  }
}

/** Claims keys by the noun they count, for the hint in a message. */
function keysByNoun(claims) {
  const out = new Map();
  for (const [key, claim] of Object.entries(claims ?? {})) if (claim?.noun) out.set(claim.noun, [...(out.get(claim.noun) ?? []), key]);
  return out;
}

/**
 * Claims on one raw line: `{ tokens: [{ key, text }], untokenized: [{ key, text }] }`. Tokens are
 * read before comments are stripped (stripping them would leave a bare number behind).
 */
export function lineClaims(line) {
  const tokens = [];
  const masked = line.replace(TOKEN, (match, key, text) => {
    tokens.push({ key, text: text.trim() });
    return " ".repeat(match.length);
  });
  const prose = stripLinkTargets(stripInlineCode(masked.replace(/<!--.*?(?:-->|$)/g, (match) => " ".repeat(match.length))));
  const untokenized = [];
  for (const match of prose.matchAll(COUNT)) untokenized.push({ key: `${match[2].toLowerCase()}:${match[1].replace(/,/g, "")}`, text: match[0].trim(), noun: match[2].toLowerCase() });
  for (const match of prose.matchAll(NODE)) untokenized.push({ key: `node:${match[1]}`, text: match[0].trim(), noun: "node" });
  for (const match of prose.matchAll(PACKAGE)) {
    untokenized.push(match[1] ? { key: `${match[1]}:${match[2]}`, text: match[0], noun: "version" } : { key: `pnpm:${match[3]}`, text: match[0], noun: "pnpm" });
  }
  return { tokens, untokenized };
}

export const gate = {
  name: NAME,
  description: "counts and versions in prose sit in <!-- n: key --> tokens whose values match scripts/docs/claims.json",
  check(context, report) {
    const data = readClaims(context);
    if (data.error) {
      report(CLAIMS_FILE, 0, "claim-unknown-key", data.error, warn("claims.json"));
      return;
    }
    if (data.missing) context.note(`${CLAIMS_FILE} does not exist: count tokens are not checked (run node scripts/docs/generators/claims.mjs)`);
    const claims = data.claims ?? null;
    const hints = keysByNoun(claims);
    const hint = (noun) => {
      if (noun === "node") return "the node-tested or node-declared key";
      if (noun === "version" || noun === "pnpm") return "a version:<package> or pnpm-version key";
      const keys = hints.get(noun);
      return keys ? `the ${keys.join(" or ")} key` : `a new key (add it to scripts/docs/generators/claims.mjs, read from the registry that holds the count)`;
    };
    for (const page of context.pages) {
      if (page.generated) continue;
      page.lines.forEach((line, index) => {
        if (page.scan.inFence[index] || page.scan.inComment[index]) return;
        const { tokens, untokenized } = lineClaims(line);
        for (const token of tokens) {
          if (!claims) continue;
          const claim = claims[token.key];
          if (!claim) report(page.file, index, "claim-unknown-key", `the count token names \`${token.key}\`, which ${CLAIMS_FILE} does not have`, warn(token.key));
          else if (String(claim.value) !== token.text) report(page.file, index, "claim-mismatch", `the count token \`${token.key}\` says "${token.text}"; ${CLAIMS_FILE} says "${claim.value}" (from ${claim.from})`, warn(token.key));
        }
        for (const claim of untokenized) {
          report(page.file, index, "claim-untokenized", `"${claim.text}" is a typed ${claim.noun === "node" || claim.noun === "version" || claim.noun === "pnpm" ? "version" : "count"}; write the number as <!-- n: <key> -->…<!-- /n --> with ${hint(claim.noun)}`, warn(claim.key));
        }
      });
    }
  }
};
