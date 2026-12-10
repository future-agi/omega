/**
 * @module emit/_shapes
 *
 * The documented shape of every JSON file the agent outputs write, as data, and a checker.
 * The emitters check what they write (a mismatch is a builder bug and fails the build);
 * scripts/docs/generators/api-json.mjs and the `llms-contract` docs gate check a built site
 * with the same function. A helper the emitters share; it imports nothing.
 *
 *   shapeOf(path)          the shape name for a site path, or null (`api/options/X.json` -> "api/options/*")
 *   checkShape(name, v)    a list of problems, empty when `v` has the shape
 *
 * Shapes: `s` string, `s?` string or null, `n` number, `b` boolean, `[x]` array of x,
 * `{…}` object with at least those keys (others allowed), `"a|b"` one of those strings,
 * `/re/` a string matching it.
 */

const SHA = /^sha256:[0-9a-f]{64}$/;
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HEADING = { depth: "n", text: "s", id: "s" };
const FIELD = { name: "s", type: "s?", required: "b?", default: "s?", description: "s?", providers: "[s]?", example: "s?" };
const ENTRY = { text: "s", page: "s", anchor: "s", url: "s" };

export const SHAPES = {
  "api/pages.json": {
    "doc-version": "s",
    site: { title: "s", baseUrl: "s", repoUrl: "s", repoRef: "s", repoPublic: "b", prerelease: "b" },
    pages: [
      {
        slug: "s", title: "s", url: "s", markdown: "s", canonical: "s", source: "s", tab: "s?", group: "s?", type: "s?", status: "s?",
        evidence: "s?", requires: "s?", "applies-to": ["s"], vendor: "s?", "last-changed": "s?", lead: "s", headings: [HEADING]
      }
    ]
  },
  "api/symbols.json": {
    "doc-version": "s",
    symbols: [{ name: "s", kind: "s?", import: "s?", summary: "s?", surface: "sdk|core", page: "s?", anchor: "s?", url: "s?", markdown: "s?", signature: "s?" }]
  },
  "api/options/index.json": { "doc-version": "s", types: [{ type: "s", id: "s", file: "s", page: "s?", anchor: "s?" }] },
  "api/options/*": { "doc-version": "s", type: "s", id: "s", module: "s?", declaredIn: "s?", page: "s?", anchor: "s?", url: "s?", fields: [FIELD] },
  "api/examples.json": {
    "doc-version": "s",
    evidenceFile: "s?",
    examples: [
      {
        path: "s", runner: "s?", test: "s?",
        pages: [{ page: "s", anchor: "s?", url: "s", lines: "s?" }],
        evidence: { status: "passed|failed|not-run|no-evidence-file", runner: "s?" }
      }
    ]
  },
  "api/errors.json": { "doc-version": "s", errors: [{ name: "s", ...ENTRY }], messages: [ENTRY] },
  // The whole search index (search/json-api.mjs, B9). `shards` (shard key -> term -> postings) and
  // `docs` (each page's section rows) are maps and tuples this checker describes only by kind.
  "api/search.json": { v: "n", about: "s", meta: { v: "n", docs: "n", shards: ["s"] }, shards: {}, facets: {} },
  ".well-known/skills/index.json": { skills: [{ name: SKILL_NAME, description: "s", files: ["s"] }] },
  ".well-known/agent-skills/index.json": {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: [{ name: SKILL_NAME, type: "skill-md|archive", description: "s", url: "s", digest: SHA }]
  },
  ".well-known/ai-catalog.json": {
    specVersion: "1.0",
    "doc-version": "s",
    host: { displayName: "s", identifier: "s", documentationUrl: "s" },
    entries: [{ identifier: "s", displayName: "s", type: "s", url: "s", description: "s", tags: ["s"], representativeQueries: ["s"] }]
  }
};

/** The shape name for a site path, or null when no shape is documented for it. */
export function shapeOf(sitePath) {
  if (Object.hasOwn(SHAPES, sitePath)) return sitePath;
  if (/^api\/options\/[^/]+\.json$/.test(sitePath)) return "api/options/*";
  return null;
}

function check(shape, value, where, problems) {
  const fail = (what) => problems.push(`${where || "(top)"}: expected ${what}, found ${value === null ? "null" : Array.isArray(value) ? "an array" : typeof value}`);
  if (shape instanceof RegExp) {
    if (typeof value !== "string" || !shape.test(value)) problems.push(`${where}: expected a string matching ${shape}, found ${JSON.stringify(value)}`);
    return;
  }
  if (typeof shape === "string") {
    const optional = shape.endsWith("?");
    const base = optional ? shape.slice(0, -1) : shape;
    if (optional && value === null) return;
    if (base === "s") return typeof value === "string" ? undefined : fail("a string");
    if (base === "n") return typeof value === "number" ? undefined : fail("a number");
    if (base === "b") return typeof value === "boolean" ? undefined : fail("a boolean");
    if (base === "[s]") return Array.isArray(value) && value.every((item) => typeof item === "string") ? undefined : fail("an array of strings");
    const choices = base.split("|");
    if (!choices.includes(value)) problems.push(`${where}: expected ${choices.map((choice) => JSON.stringify(choice)).join(" or ")}, found ${JSON.stringify(value)}`);
    return;
  }
  if (Array.isArray(shape)) {
    if (!Array.isArray(value)) return fail("an array");
    value.forEach((item, index) => check(shape[0], item, `${where}[${index}]`, problems));
    return;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("an object");
  for (const [key, inner] of Object.entries(shape)) {
    if (!Object.hasOwn(value, key)) {
      problems.push(`${where ? `${where}.` : ""}${key}: missing`);
      continue;
    }
    check(inner, value[key], where ? `${where}.${key}` : key, problems);
  }
}

/** Problems with `value` against the shape `name`; empty when it matches. */
export function checkShape(name, value) {
  if (!Object.hasOwn(SHAPES, name)) return [`no shape named ${name}`];
  const problems = [];
  check(SHAPES[name], value, "", problems);
  return problems;
}

/** Throw when `value` does not have the shape of `sitePath` (an emitter's own output). */
export function assertShape(sitePath, value) {
  const name = shapeOf(sitePath);
  if (!name) return;
  const problems = checkShape(name, value);
  if (problems.length > 0) throw new Error(`${sitePath} does not have its documented shape (emit/_shapes.mjs): ${problems.slice(0, 5).join("; ")}`);
}
