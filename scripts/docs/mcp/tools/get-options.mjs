/**
 * @module docs-mcp/tools/get-options
 *
 * `get_options`: every field of a public options, config or policy type, as JSON: name, type,
 * required, default and description, the same table the docs pages show.
 *
 * Where the table comes from, in order:
 *   1. `api/options/<Type>.json`, when the build emits the static JSON API and the file carries
 *      a page's table;
 *   2. the generated fields table on a site page (`<!-- fields: <Type> -->` … `<!-- /fields -->`),
 *      with the section above it as the prose to cite;
 *   3. computed from the checkout's TypeScript source by the options-table generator itself
 *      (scripts/docs/generate-options-tables.mjs, the same code that writes those page tables),
 *      when no page carries the table yet. The first computed call loads the TypeScript program
 *      (about 2 seconds); later calls reuse it.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readApi, twinHeadings } from "../catalog.mjs";
import { PROVENANCE, S } from "../schema.mjs";
import { searchDocs } from "../search.mjs";
import { citeLine, pageCanonical, ToolError } from "./_shared.mjs";

let program = null;

async function generator(repoRoot) {
  return import(pathToFileURL(path.join(repoRoot, "scripts", "docs", "generate-options-tables.mjs")).href);
}

/** Split one GFM table row into cells (a `\|` stays in its cell). */
export function tableCells(line) {
  const cells = [];
  let cell = "";
  const body = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "\\" && body[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (body[index] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += body[index];
  }
  cells.push(cell.trim());
  return cells;
}

const unticked = (value) => value.replace(/^`(.*)`$/, "$1");
const orNull = (value) => (value === undefined || value === "" || value === "—" ? null : value);

/** The fields of a generated table's rows (Name | Type | Required | Default | Description). */
export function parseFieldsTable(lines) {
  const rows = lines.filter((line) => line.trim().startsWith("|")).slice(2);
  return rows.map((line) => {
    const [name, type, required, fallback, description] = tableCells(line);
    return { name: unticked(name), type, required: required === "Yes", default: orNull(unticked(fallback ?? "")), description: orNull(description) ?? "" };
  });
}

async function fromPages(catalog, type, repoRoot) {
  const { findRegions } = await generator(repoRoot);
  for (const page of catalog.pages) {
    if (!page.source) continue;
    const file = path.join(repoRoot, page.source);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, "utf8");
    if (!text.includes("<!-- fields:")) continue;
    const { lines, regions } = findRegions(text);
    const region = regions.find((candidate) => candidate.ref === type || candidate.ref.endsWith(`#${type}`));
    if (!region) continue;
    const headings = (await twinHeadings(lines)).filter((heading) => heading.line < region.start);
    const anchor = headings.at(-1)?.depth > 1 ? headings.at(-1).id : null;
    return { source: "page", page, anchor, fields: parseFieldsTable(lines.slice(region.start + 1, region.end)) };
  }
  return null;
}

async function computed(type, repoRoot) {
  const g = await generator(repoRoot);
  program ??= g.createOptionsProgram(repoRoot);
  const resolved = g.resolveRegionRef(program, type, []);
  if (resolved.error) throw new ToolError(`${resolved.error}. get_options takes an exported options, config or policy type name, such as RunAgentOptions.`);
  let listed = [];
  try {
    listed = JSON.parse(readFileSync(path.join(repoRoot, g.TYPES_FILE), "utf8")).types ?? [];
  } catch {
    listed = [];
  }
  const names = new Set(listed.map((entry) => entry.name));
  const rows = g.fieldRows(program, resolved.symbol, { links: { type: (named, label) => `\`${label}\``, source: (text) => text }, names });
  const entry = listed.find((candidate) => candidate.id === type || candidate.name === type);
  return {
    source: "computed",
    module: entry?.module ?? null,
    declaredIn: entry?.declaredIn ?? null,
    fields: rows.map((row) => ({ name: row.name, type: row.type, required: row.required, default: row.default ?? null, description: row.description ?? "", declared_at: row.declaredAt ?? null }))
  };
}

/**
 * The type's `api/options/<file>` (shape: docs/public-docs/site/emit/_shapes.mjs), found through
 * `api/options/index.json`, but only when it carries a page's table: for a type no page shows,
 * the JSON API lists field names only, and the computed table below is complete.
 */
function fromApi(catalog, type, bare) {
  const index = readApi(catalog.dir, "options/index.json");
  const entry = (Array.isArray(index?.types) ? index.types : []).find((candidate) => candidate.id === type || candidate.type === type) ??
    (Array.isArray(index?.types) ? index.types : []).find((candidate) => candidate.type === bare);
  const file = entry?.file ? String(entry.file).replace(/^api\//, "") : null;
  const api = file ? readApi(catalog.dir, file.startsWith("options/") ? file : `options/${file}`) : null;
  if (!api?.page || !Array.isArray(api.fields)) return null;
  const text = (value) => (value === undefined || value === null ? null : String(value));
  return {
    source: "api",
    module: api.module ?? null,
    declaredIn: api.declaredIn ?? null,
    prose: api.url ?? `${api.page}.html${api.anchor ? `#${api.anchor}` : ""}`,
    fields: api.fields.map((field) => ({
      name: String(field.name),
      type: text(field.type) ?? "",
      required: Boolean(field.required),
      default: text(field.default),
      description: text(field.description) ?? "",
      ...(field.example ? { example: String(field.example) } : {}),
      ...(Array.isArray(field.providers) ? { providers: field.providers.map(String) } : {})
    }))
  };
}

const FIELD = S.object(
  {
    name: S.string("The field name."),
    type: S.string("Its type, as the docs table renders it (Markdown)."),
    required: S.boolean("True when the field must be given."),
    default: { type: ["string", "null"], description: "The default when the field is omitted, or null when none is documented." },
    description: S.string("What the field does (empty when it has no TSDoc yet)."),
    declared_at: { type: ["string", "null"], description: "Where the field is declared (path:line), when computed from source." },
    example: S.string("A tested example of the field, when the docs table links one."),
    providers: S.array(S.string("A provider."), "The model providers that honour the field, when the docs table records them.")
  },
  ["name", "type", "required", "default", "description"]
);

export const tool = {
  name: "get_options",
  title: "Get every option of an Omega type",
  description:
    "Get every field of an Omega options, config or policy type (for example RunAgentOptions, DefineAgentOptions, OmegaAppOptions, SandboxPolicy) as JSON: name, type, required, default and description. " +
    "Use it for ANY configuration question instead of guessing option names or defaults. Write Module#Name (for example @omega/core#ToolDefinition) when two packages export the same name.",
  inputSchema: S.object({ type: S.string("The type name, or <module>#<Name>.", { minLength: 1, maxLength: 200 }) }, ["type"]),
  outputSchema: S.object(
    {
      type: S.string("The type looked up."),
      ...PROVENANCE,
      table_source: { type: "string", enum: ["api", "page", "computed"], description: "Where the table came from: the JSON API, a docs page, or the TypeScript source." },
      module: { type: ["string", "null"], description: "The package that exports it, when known." },
      declared_in: { type: ["string", "null"], description: "The source file that declares it, when known." },
      prose_anchor: { type: ["string", "null"], description: "The section that explains the options, when a page carries the table." },
      example: { type: ["string", "null"], description: "A tested example file for the options, when the table links one." },
      fields: S.array(FIELD, "Every field, in declaration order.")
    },
    ["type", "doc-version", "canonical", "table_source", "module", "declared_in", "prose_anchor", "example", "fields"]
  ),
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(args, ctx) {
    const catalog = await ctx.catalog();
    const type = args.type.trim().replace(/`/g, "");
    if (!/^[@\w./-]+(?:#[\w$]+)?$/.test(type)) throw new ToolError(`"${args.type}" is not a type name. Pass a name such as RunAgentOptions, or <module>#<Name>.`);
    const bare = type.split("#").pop();
    let table = fromApi(catalog, type, bare);
    table ??= await fromPages(catalog, type, ctx.repoRoot);
    table ??= await computed(type, ctx.repoRoot);

    let canonical = null;
    let prose = null;
    if (table.page) {
      canonical = pageCanonical(catalog, table.page, table.anchor);
      prose = canonical;
    } else if (table.prose) {
      const url = String(table.prose);
      canonical = /^(?:https?:)?\//.test(url) ? url : catalog.canonical(url);
      prose = canonical;
    } else {
      canonical = searchDocs(catalog, { query: bare, limit: 1 }).hits[0]?.canonical ?? null;
    }
    const fields = table.fields;
    const header = `${citeLine(catalog, canonical)}\n${bare}: ${fields.length} field(s)${table.source === "computed" ? " (computed from the TypeScript source; no docs page carries this table yet)" : ""}`;
    const rows = fields.map((field) => `- ${field.name}${field.required ? " (required)" : ""}: ${field.type}${field.default !== null && field.default !== undefined ? `, default ${field.default}` : ""}${field.description ? `. ${field.description}` : ""}`);
    return {
      structured: {
        type,
        "doc-version": catalog.docVersion,
        canonical,
        table_source: table.source,
        module: table.module ?? null,
        declared_in: table.declaredIn ?? null,
        prose_anchor: prose,
        example: table.example ?? null,
        fields
      },
      text: `${header}\n\n${rows.join("\n")}`
    };
  }
};
