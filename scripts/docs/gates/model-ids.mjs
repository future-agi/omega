/**
 * @module gates/model-ids
 *
 * One source for model ids (spec P4, 5.4 rule 6): every `vendor:model` string and every known
 * model id a page shows must appear in `examples/docs/_shared/models.ts`, so pages and snippets
 * cannot drift apart or cite a model that no longer exists.
 *
 *   model-id-unlisted  a `vendor:model` string, or a bare id of a known model family, that
 *                      models.ts does not contain.
 *
 * What counts, anywhere on the page a reader sees (prose, inline code and fences; not comments,
 * link destinations or URLs):
 *   - `<vendor>:<model>` for the vendor prefixes and aliases `createProviderFromModel` and the docs
 *     use (openai, anthropic, claude, google, gemini, groq, openrouter, xai, grok, deepseek, mistral,
 *     bedrock, vertex, ollama);
 *   - bare ids of the model families: gpt-<n>..., claude-<opus|sonnet|haiku>..., gemini-<n|pro|
 *     flash|embedding>..., llama<n>..., grok-<n>..., deepseek-<chat|reasoner|coder>..., mistral-
 *     <large|small|medium|tiny|nemo>..., text-embedding-....
 * The allowed set is every string literal in models.ts, plus the model part of each
 * `vendor:model` literal. With no models.ts every id is unlisted (G2 creates the file).
 *
 * Exempt: generated pages (the price table, provider matrix and CLI reference derive ids from the
 * code; spec CR5.11), and for the same reason the Type and Default cells of a generated fields
 * table (`<!-- fields: Type -->` … `<!-- /fields -->`, scripts/docs/generate-options-tables.mjs):
 * `VertexEmbedderOptions.model` defaults to `"text-embedding-004"` because the code does. The
 * Description cell is TSDoc prose someone wrote, so it is checked like any other text.
 *
 * Also exempt: the sections of CHANGELOG.md for versions older than the one in the root package.json. They
 * say what a release did with the models of its day, so they keep names that models.ts no longer lists. The
 * section of the current version, `## Unreleased` and every other heading stay checked.
 */

import { findRegions } from "../generate-options-tables.mjs";
import { stripComments, stripLinkTargets } from "./_page.mjs";

/**
 * Lines of the page with the code-derived cells of generated fields tables blanked: the Type (2nd)
 * and Default (4th) cells of each row inside a typed fields region. Other lines are unchanged.
 */
export function withoutGeneratedCells(lines) {
  const out = [...lines];
  let regions;
  try {
    regions = findRegions(lines.join("\n")).regions;
  } catch {
    return out;
  }
  for (const region of regions) {
    for (let index = region.start + 1; index < region.end; index += 1) {
      const line = out[index];
      if (!/^\s*\|/.test(line)) continue;
      const cells = line.split(/(?<!\\)\|/);
      // cells[0] is the text before the first pipe; the columns are Name | Type | Required | Default | Description.
      if (cells.length < 7) continue;
      for (const column of [2, 4]) cells[column] = " ".repeat(cells[column].length);
      out[index] = cells.join("|");
    }
  }
  return out;
}

export const MODELS_FILE = "examples/docs/_shared/models.ts";

const VENDORS = "openai|anthropic|claude|google|gemini|groq|openrouter|xai|grok|deepseek|mistral|bedrock|vertex|ollama";
export const VENDOR_MODEL = new RegExp(`(?<![\\w.-])(?:${VENDORS}):[A-Za-z0-9][\\w.:/-]*`, "g");
export const BARE_MODEL = new RegExp(
  [
    "gpt-\\d[\\w.-]*",
    "gpt-4o[\\w.-]*",
    "claude-(?:\\d(?:[.-]\\d)?-)?(?:opus|sonnet|haiku|instant)[\\w.-]*",
    "gemini-(?:\\d|pro|flash|embedding)[\\w.-]*",
    "llama-?\\d[\\w.-]*",
    "grok-\\d[\\w.-]*",
    "deepseek-(?:chat|reasoner|coder|v\\d)[\\w.-]*",
    "mistral-(?:large|small|medium|tiny|nemo)[\\w.-]*",
    "text-embedding-[\\w.-]+"
  ]
    .map((pattern) => `(?<![\\w.:/-])${pattern}`)
    .join("|"),
  "g"
);

const CHANGELOG_FILE = "CHANGELOG.md";

/** `[major, minor, patch]` of a plain version, or undefined: a pre-release or any other text has no order here. */
function plainVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match === null ? undefined : match.slice(1).map(Number);
}

/**
 * For each line of the changelog, whether it stands in a section (`## v1.2.3 (date)`) of a version older than
 * `current`, the version of the root package.json. All false when `current` is not a plain version.
 */
export function olderReleaseLines(lines, current, inFence = []) {
  const now = plainVersion(current);
  let older = false;
  return lines.map((line, index) => {
    if (inFence[index] !== true && /^##? /.test(line)) {
      const then = plainVersion(/^## (v\S+)/.exec(line)?.[1] ?? "");
      const part = now === undefined || then === undefined ? -1 : then.findIndex((number, at) => number !== now[at]);
      older = part !== -1 && then[part] < now[part];
    }
    return older;
  });
}

function rootVersion(context) {
  try {
    return String(JSON.parse(context.readText("package.json")).version);
  } catch {
    return "";
  }
}

const trim = (id) => id.replace(/[.:/-]+$/, "");

/** The ids models.ts lists: every string literal, and the model part of each `vendor:model`. */
export function allowedModelIds(source) {
  const allowed = new Set();
  if (source === null) return allowed;
  for (const match of source.matchAll(/(["'`])((?:(?!\1)[^\\\n])+)\1/g)) {
    allowed.add(match[2]);
    const colon = match[2].indexOf(":");
    if (colon > 0) allowed.add(match[2].slice(colon + 1));
  }
  return allowed;
}

/** Model ids on one line of visible text, `vendor:model` first (its model part is not counted again). */
export function modelIdsIn(line) {
  const out = [];
  let rest = line;
  for (const match of line.matchAll(VENDOR_MODEL)) {
    // A `vendor:family*` pattern (a price rule or an allowlist entry) names models, not one model id.
    if (line[match.index + match[0].length] !== "*") out.push(trim(match[0]));
    rest = rest.slice(0, match.index) + " ".repeat(match[0].length) + rest.slice(match.index + match[0].length);
  }
  for (const match of rest.matchAll(BARE_MODEL)) out.push(trim(match[0]));
  return out.filter((id) => id.length > 0);
}

export const gate = {
  name: "model-ids",
  description: "every vendor:model string and known model id is listed in examples/docs/_shared/models.ts",
  check(context, report) {
    const source = context.readText(MODELS_FILE);
    if (source === null) context.note(`${MODELS_FILE} does not exist yet: every model id a page shows is unlisted`);
    const allowed = allowedModelIds(source);
    for (const page of context.pages) {
      if (page.generated) continue;
      const shown = withoutGeneratedCells(page.lines);
      const older = page.file === CHANGELOG_FILE ? olderReleaseLines(page.lines, rootVersion(context), page.scan.inFence) : [];
      shown.forEach((line, index) => {
        if (page.scan.inComment[index] || older[index] === true) return;
        const visible = stripLinkTargets(page.scan.inFence[index] ? line : stripComments(line));
        for (const id of modelIdsIn(visible)) {
          if (allowed.has(id)) continue;
          report(page.file, index, "model-id-unlisted", `model id \`${id}\` is not in ${MODELS_FILE}; use an id from there (one default per vendor) so pages and snippets agree`, {
            key: id,
            severity: page.stub ? "warning" : undefined
          });
        }
      });
    }
  }
};
