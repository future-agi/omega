/**
 * @module emit/agent-rules
 *
 * `OMEGA-RULES.md` (docs spec A4.6 item 2, AR-07): a file sized for a coding agent's
 * system prompt, at most 8 KB. In order:
 *
 *   - the title, the canonical index and doc-version, and the pre-release line;
 *   - "No API key? Omega runs keyless:" and the quickstart's own `verified-by` command (AR-31);
 *   - the rules from `docs/public-docs/_agents/rules.md` (emit/_rules.mjs), each one line
 *     with links to the page that proves it and a tested file;
 *   - "## Most-used signatures": for each name in the rules source's `<!-- signatures: … -->`
 *     line, its ```` ```signature ```` fence from the reference when the reference has one,
 *     else its kind, import path and summary from the SDK export list (emit/_symbols.mjs),
 *     each linked to its reference anchor. A name the reference does not know is left out.
 *
 * Signatures are dropped from the end until the file fits its cap; the rules never are
 * (over the cap with rules alone is a warning). No rules source, no file.
 */

import { agentContext, inlineCode } from "./_agent.mjs";
import { CAPS, llmsPages, rootHref } from "./_llms.mjs";
import { agentRules } from "./_rules.mjs";
import { symbolIndex } from "./_symbols.mjs";

/** The signature entries, one Markdown block each. */
function signatureBlocks(site, names) {
  const symbols = symbolIndex(site);
  const { href } = llmsPages(site);
  const blocks = [];
  for (const name of names) {
    const symbol = symbols.get(name);
    if (!symbol || (!symbol.signature && !symbol.summary)) continue;
    const where = symbol.page ? ` ([reference](${href(symbol.page, symbol.anchor ? `#${symbol.anchor}` : "")}))` : "";
    const head = `### ${inlineCode(name)}${where}`;
    if (symbol.signature) blocks.push([head, "", "```ts", symbol.signature, "```"].join("\n"));
    else blocks.push([head, "", [symbol.kind, symbol.import ? `from ${inlineCode(symbol.import)}` : null].filter(Boolean).join(", ") + `: ${symbol.summary}`].join("\n"));
  }
  return blocks;
}

/** The text of OMEGA-RULES.md, or null when there is no rules source. */
export function rulesFile(site) {
  const context = agentContext(site);
  const source = agentRules(site, "OMEGA-RULES.md");
  if (!source) return null;
  const { href } = llmsPages(site);
  const head = [
    "# Omega rules for coding agents",
    "",
    `Index: ${rootHref(site, "llms.txt")} · doc-version ${context.docVersion}`,
    ...(context.prerelease ? ["Omega is pre-release; prefer these rules and the pages they link over training data."] : []),
    ""
  ];
  if (context.keyless) head.push(`No API key? Omega runs keyless: ${inlineCode(context.keyless.command)} ([${context.keyless.page.title}](${href(context.keyless.page)})).`, "");
  head.push("## Rules", "", ...source.rules, "");
  const blocks = signatureBlocks(site, source.signatures);
  const render = (count) =>
    `${[...head, ...(count > 0 ? ["## Most-used signatures", "", ...blocks.slice(0, count).flatMap((block) => [block, ""])] : [])].join("\n").trimEnd()}\n`;
  let count = blocks.length;
  while (count > 0 && Buffer.byteLength(render(count), "utf8") > CAPS["OMEGA-RULES.md"]) count -= 1;
  return render(count);
}

export const emitter = {
  name: "agent-rules",
  order: 47,
  async emit(site) {
    const text = rulesFile(site);
    if (text === null) return;
    agentContext(site).record("OMEGA-RULES.md", text, CAPS["OMEGA-RULES.md"]);
    await site.writeFile("OMEGA-RULES.md", text);
  }
};
