/**
 * @module gates/agent-rules
 *
 * The instructions coding agents get are rules with proof, in names that exist (A4.10, AR-07,
 * AR-13). Three files are read:
 *
 *   docs/public-docs/_agents/rules.md            the source of the agent rules (B8 seeds it,
 *                                                AX2 owns it); llms.txt and OMEGA-RULES.md are
 *                                                generated from it
 *   OMEGA-RULES.md                               the built rules file (read from the site build)
 *   examples/docs/get-started/AGENTS.template.md the AGENTS.md a user copies (AX2)
 *
 *   rule-no-page             a rule (a list item in rules.md) links no built page: a rule must
 *                            name the page that proves it
 *   rule-no-tested-file      a rule links no tested file (a repository file a CI runner executes
 *                            or reaches, or a cookbook recipe; see hub-decision's example rule)
 *   unknown-identifier       an inline-code name in any of the three files that is not current:
 *                              `omega <family> …`  a CLI family or alias (packages/cli main dispatch)
 *                              `OMEGA_*`           an env var in scripts/docs/env-descriptions.json
 *                              `@omega/<pkg>[/x]`  a workspace package or one of its export paths
 *                              `camelCase`, `PascalCase`, `name(args)`  a value export
 *                                                  (scripts/docs/sdk-reference.exports.json), an
 *                                                  exported type in packages/*\/src, or a field of
 *                                                  a listed option type (scripts/docs/options-types.json)
 *                              `Type.member`       Type as above; for a listed option type, member
 *                                                  must be one of its fields
 *                            Lower-case single words, lower-case dotted names (`app.run`), flags,
 *                            paths and `vendor:model` ids are not read here (G5's
 *                            prose-identifiers and the model-ids gate own them).
 *
 * A missing rules.md or template is noted, not reported: llms-contract already reports the
 * missing OMEGA-RULES.md, and AX2 writes the template. Every finding is a warning (A4 E13.8).
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { readDispatchFamilies } from "../generate-cli-reference.mjs";
import { typeExports, valueExports } from "./diagram-ids.mjs";
import { exampleTest, isPage, relativeTargets } from "./hub-decision.mjs";
import { proseLines } from "./_page.mjs";
import { builtSite } from "./_site.mjs";

const NAME = "agent-rules";
export const RULES_FILE = "docs/public-docs/_agents/rules.md";
export const TEMPLATE_FILE = "examples/docs/get-started/AGENTS.template.md";
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/;
/** JavaScript and TypeScript globals a rule may name; they are not Omega exports. */
const GLOBALS = new Set(
  "AbortController AbortSignal Array ArrayBuffer AsyncIterable AsyncIterator Boolean Buffer Date Error Function Headers Iterable JSON Map Number Object Partial Promise ReadableStream Readonly ReadonlyArray Record RegExp Request Required Response Set String Symbol TypeError URL Uint8Array".split(" ")
);
const warn = (key) => ({ key, severity: "warning" });

function readJson(root, relative) {
  try {
    return JSON.parse(readFileSync(path.join(root, relative), "utf8"));
  } catch {
    return null;
  }
}

/** CLI family names and aliases, from the main dispatch in source (or the built CLI). */
function cliFamilies(root) {
  for (const relative of ["packages/cli/src/cli-main.ts", "packages/cli/dist/cli-main.js"]) {
    const file = path.join(root, relative);
    if (!existsSync(file)) continue;
    try {
      return new Set(readDispatchFamilies(readFileSync(file, "utf8")).flatMap((family) => [family.dispatchName, ...family.aliases]));
    } catch {
      // a dispatch the reader cannot follow: try the next source
    }
  }
  return null;
}

/** Package names and their export subpaths (`@omega/core`, `@omega/core/harness-os-sandbox`). */
function packageNames(root) {
  const names = new Set();
  let entries = [];
  try {
    entries = readdirSync(path.join(root, "packages"), { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return names;
  }
  for (const entry of entries) {
    const manifest = readJson(root, `packages/${entry.name}/package.json`);
    if (!manifest?.name) continue;
    names.add(manifest.name);
    const exported = manifest.exports && typeof manifest.exports === "object" ? Object.keys(manifest.exports) : [];
    for (const key of exported) if (key.startsWith("./")) names.add(`${manifest.name}/${key.slice(2)}`);
  }
  return names;
}

/** Every name the rule files may use, read once per run. */
export function knownNames(root) {
  const options = readJson(root, "scripts/docs/options-types.json");
  const fieldsOf = new Map();
  for (const type of options?.types ?? []) {
    fieldsOf.set(type.name, new Set((type.fields ?? []).map((field) => (typeof field === "string" ? field : field.name))));
  }
  const allFields = new Set([...fieldsOf.values()].flatMap((fields) => [...fields]));
  const env = readJson(root, "scripts/docs/env-descriptions.json");
  let types = null;
  return {
    values: valueExports(root) ?? new Set(),
    types: () => (types ??= typeExports(root)),
    fieldsOf,
    allFields,
    families: cliFamilies(root),
    env: new Set(Object.keys(env?.variables ?? {})),
    packages: packageNames(root)
  };
}

/** Why an inline-code token names nothing current, or null (also for tokens this gate does not read). */
export function unknownReason(token, names) {
  const text = token.trim();
  const family = /^omega\s+([a-z][\w-]*)/.exec(text);
  if (family) return names.families && !names.families.has(family[1]) ? `\`omega ${family[1]}\` is not a CLI family or alias` : null;
  if (/^OMEGA_[A-Z0-9_]+$/.test(text)) return names.env.has(text) ? null : `${text} is not an env var in scripts/docs/env-descriptions.json`;
  if (/^@omega\/[\w-]+(?:\/[\w./-]+)?$/.test(text)) return names.packages.has(text) ? null : `${text} is not a workspace package or one of its export paths`;
  const isExport = (name) => GLOBALS.has(name) || names.values.has(name) || names.types().has(name) || names.fieldsOf.has(name);
  const dotted = /^([A-Z][\w$]*)\.([A-Za-z_$][\w$]*)(?:\([^()]*\))?$/.exec(text);
  if (dotted) {
    if (!isExport(dotted[1])) return `\`${dotted[1]}\` is not an export or exported type`;
    const fields = names.fieldsOf.get(dotted[1]);
    return fields && fields.size > 0 && !fields.has(dotted[2]) ? `\`${dotted[2]}\` is not a field of ${dotted[1]}` : null;
  }
  const bare = /^([A-Za-z_$][\w$]*)(?:\([^()]*\))?$/.exec(text);
  if (!bare || !/^[A-Z]|[a-z0-9][A-Z]/.test(bare[1])) return null;
  return isExport(bare[1]) || names.allFields.has(bare[1]) ? null : `\`${bare[1]}\` is not an export, an exported type or an option field`;
}

/** Inline-code spans on prose lines: `{ index, token }` (index 0-based). */
function codeSpans(lines) {
  const out = [];
  lines.forEach((line, index) => {
    if (line === null) return;
    for (const match of line.matchAll(/(`+)(.+?)\1(?!`)/g)) out.push({ index, token: match[2] });
  });
  return out;
}

/** The prose lines of a file that is not a scanned page: fences dropped, single-line comments blanked. */
function plainProse(lib, text) {
  const scan = lib.scanMarkdown(text);
  return scan.lines.map((line, index) => (scan.inFence[index] || scan.inComment[index] ? null : line.replace(/<!--.*?(?:-->|$)/g, (match) => " ".repeat(match.length))));
}

export const gate = {
  name: NAME,
  description: "each agent rule links a built page and a tested file, and every name in the rule files and the AGENTS.md template is current",
  async check(context, report) {
    const selected = (file) => context.full || context.pages.some((page) => page.file === file);
    let names = null;
    const identifiers = (file, lines, label = null) => {
      names ??= knownNames(context.root);
      for (const { index, token } of codeSpans(lines)) {
        const reason = unknownReason(token, names);
        // a finding in the built OMEGA-RULES.md is reported at line 1 of its source: its lines are not the source's
        if (reason) report(file, label ? 0 : index, "unknown-identifier", label ? `${label}: ${reason}` : reason, warn(token.trim()));
      }
    };

    const rules = context.pageByFile?.get(RULES_FILE) ?? null;
    if (!rules && !context.isFile(RULES_FILE)) context.note(`${RULES_FILE} does not exist yet (B8 seeds it): no agent rules to check`);
    else if (selected(RULES_FILE)) {
      const text = rules?.text ?? context.readText(RULES_FILE);
      const lines = rules ? proseLines(rules) : plainProse(context.lib, text);
      const isExample = exampleTest(context);
      lines.forEach((line, index) => {
        const item = line === null ? null : LIST_ITEM.exec(line);
        if (!item) return;
        const { links, code } = relativeTargets(RULES_FILE, item[1]);
        const key = item[1].replace(/\s+/g, " ").trim().slice(0, 80);
        if (!links.some((target) => isPage(context, target))) report(RULES_FILE, index, "rule-no-page", `the rule "${key}" links no built page that proves it`, warn(key));
        if (![...links, ...code].some(isExample)) report(RULES_FILE, index, "rule-no-tested-file", `the rule "${key}" links no tested file (a CI-run file or a cookbook recipe)`, warn(key));
      });
      identifiers(RULES_FILE, lines);
    }

    if (!context.isFile(TEMPLATE_FILE)) context.note(`${TEMPLATE_FILE} does not exist yet (AX2 writes it)`);
    else if (context.full) identifiers(TEMPLATE_FILE, plainProse(context.lib, context.readText(TEMPLATE_FILE)));

    if (!context.full || !context.isFile("docs/public-docs/index.md")) return;
    const site = await builtSite(context);
    const built = site.ok ? site.file("OMEGA-RULES.md") : null;
    if (built !== null) identifiers(context.isFile(RULES_FILE) ? RULES_FILE : "docs/public-docs/site/emit/index.mjs", plainProse(context.lib, built), "OMEGA-RULES.md (built)");
  }
};
