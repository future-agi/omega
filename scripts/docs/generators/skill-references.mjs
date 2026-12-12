#!/usr/bin/env node
/**
 * Generate the reference files of the omega-core agent skill, skills/omega-core/references/*.md,
 * from the data the docs reference pages are generated from. An agent reads these on demand, so
 * each one is a plain table with no prose that could go stale.
 *
 *   node scripts/docs/generators/skill-references.mjs           # write the files
 *   node scripts/docs/generators/skill-references.mjs --check   # exit 1 if any file is out of date
 *
 * Where each file comes from:
 *   sdk-exports.md     scripts/docs/sdk-reference.exports.json (written by generate-sdk-reference.mjs
 *                      from the SDK surface) and scripts/docs/sdk-ee-exports.json (the names that need a hosted server).
 *   providers.md       the `vendor:` routes in packages/core/src/models.ts (MODEL_VENDOR_ROUTES and the
 *                      Anthropic branch of createProviderFromModel), the native-protocol prefixes from
 *                      the built @omega/core (NATIVE_PROTOCOL_VENDOR_INFO, so run after `pnpm build`),
 *                      and the example ids and the Vertex key variable in examples/docs/_shared/models.ts.
 *   options-core.md    scripts/docs/options-types.json: every public option type outside @omega/memory.
 *   options-memory.md  scripts/docs/options-types.json: the @omega/memory option types.
 *
 * There is no errors index yet: no generator lists the error classes and codes. Add it here when one
 * does. Any input that cannot be parsed fails the run; nothing is skipped silently.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, finishOutputs, generatedBanner, inlineCode, parseGeneratorArgs, tableCell, writeOutput } from "../lib.mjs";

export const SCRIPT = "generators/skill-references.mjs";
export const OUT_DIR = path.join(REPO_ROOT, "skills", "omega-core", "references");

const read = (relative) => readFileSync(path.join(REPO_ROOT, relative), "utf8");
const readJson = (relative) => JSON.parse(read(relative));

/**
 * The four harness functions whose bare `@omega/sdk` export takes an internal first argument
 * (packages/core/src/harness-os/sdk/define-agent-process.ts, define-society.ts,
 * run-governed-command.ts, define-memory-view.ts). Readers call them on the harness handle.
 */
export const HANDLE_METHODS = new Set(["defineAgentProcess", "defineSociety", "runGovernedCommand", "defineMemoryView"]);

function header(title, lead) {
  return [`# ${title}`, "", generatedBanner(SCRIPT), "", lead, ""];
}

// ── sdk-exports.md ────────────────────────────────────────────────────────────────────────────────

/** The Needs cell of a name that calls a hosted Omega server: the words reference/sdk-api.md's pill uses. */
const HOSTED = "hosted server";

export function sdkExportsPage(exportsJson, eeJson) {
  const ee = eeJson.exports ?? {};
  const eeSubpaths = eeJson.subpaths ?? {};
  if (!Array.isArray(exportsJson.sdk) || exportsJson.sdk.length === 0) throw new Error("sdk-reference.exports.json has no `sdk` entries");
  const rows = [...exportsJson.sdk].sort((a, b) => a.name.localeCompare(b.name));
  const subpaths = [...(exportsJson.sdkSubpaths ?? [])].sort((a, b) => a.importPath.localeCompare(b.importPath));
  const rowNeeds = (entry) => (Object.hasOwn(ee, entry.name) ? HOSTED : "");
  const subpathNeeds = (subpath) => (Object.hasOwn(eeSubpaths, `.${subpath.importPath.slice("@omega/sdk".length)}`) || subpath.ee ? HOSTED : "");
  // The Needs column and its note appear only when a listed name carries the badge, as on reference/sdk-api.md.
  const badged = rows.some((entry) => rowNeeds(entry)) || subpaths.some((subpath) => subpathNeeds(subpath));
  const needsCell = (needs) => (badged ? [needs] : []);
  const tableRow = (cells) => `| ${cells.join(" | ")} |`;
  const lines = header(
    "`@omega/sdk` value exports",
    "Every value `@omega/sdk` exports. Import these names from `@omega/sdk`; the omega-core skill's Set up section says how to import them inside the checkout before the packages are published."
  );
  const columns = ["Name", "Kind", "Defined in", ...needsCell("Needs"), "Summary"];
  lines.push(tableRow(columns), tableRow(columns.map(() => "---")));
  for (const entry of rows) {
    const from = entry.from.startsWith(".") ? "@omega/sdk" : entry.from;
    let summary = entry.summary ?? "No doc comment yet.";
    if (HANDLE_METHODS.has(entry.name)) {
      summary += ` Call it as \`harness.${entry.name}(...)\` on the handle \`defineHarness(...).start()\` returns: the bare export takes an internal first argument.`;
    }
    lines.push(tableRow([inlineCode(entry.name), entry.kind, inlineCode(from), ...needsCell(rowNeeds(entry)), tableCell(summary)]));
  }
  if (subpaths.length > 0) {
    const subpathColumns = ["Import path", ...needsCell("Needs"), "Summary"];
    lines.push("", "## Other entry points", "", tableRow(subpathColumns), tableRow(subpathColumns.map(() => "---")));
    for (const subpath of subpaths) {
      lines.push(tableRow([inlineCode(subpath.importPath), ...needsCell(subpathNeeds(subpath)), tableCell(subpath.summary ?? "No doc comment yet.")]));
    }
  }
  if (badged) {
    lines.push("", `A name marked "${HOSTED}" talks to a hosted Omega server and does nothing useful without one. This repository does not ship that server; it is part of the hosted Future AGI product, which is not available in this release.`);
  }
  lines.push("");
  return lines.join("\n");
}

// ── providers.md ──────────────────────────────────────────────────────────────────────────────────

/** The body of the object literal that opens with `opener` after `marker` in `source`. */
function objectEntries(source, marker, file, opener = "= {") {
  const at = source.indexOf(marker);
  if (at === -1) throw new Error(`${file}: \`${marker}\` not found`);
  const start = source.indexOf(opener, at + marker.length);
  const open = start === -1 ? -1 : start + opener.length - 1;
  let depth = 0;
  let close = -1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}" && (depth -= 1) === 0) {
      close = index;
      break;
    }
  }
  if (open === -1 || close === -1) throw new Error(`${file}: the object after \`${marker}\` is not closed`);
  return source.slice(open + 1, close);
}

/** The `vendor:` routes of createProviderFromModel, read from its source. */
export function vendorRoutes(modelsSource) {
  const file = "packages/core/src/models.ts";
  const body = objectEntries(modelsSource, "const MODEL_VENDOR_ROUTES", file);
  const routes = [];
  for (const match of body.matchAll(/^\s*(\w+):\s*\{\s*baseUrl:\s*"([^"]+)",\s*apiKeyEnv:\s*"([A-Z0-9_]+)",(?:\s*apiKeyEnvAliases:\s*\[([^\]]*)\],)?\s*kind:\s*"([\w-]+)"\s*\}/gm)) {
    const aliases = [...(match[4] ?? "").matchAll(/"([A-Z0-9_]+)"/g)].map((alias) => alias[1]);
    routes.push({
      prefix: match[1],
      baseUrl: match[2],
      keyEnv: match[3],
      wire: match[5],
      ...(aliases.length > 0 ? { keyText: [match[3], ...aliases].map(inlineCode).join(", then ") } : {})
    });
  }
  // A row that fails the pattern above must not vanish: count the entries the source declares.
  const declared = [...body.matchAll(/^\s*\w+:\s*\{\s*baseUrl:/gm)].length;
  if (declared !== routes.length) throw new Error(`${file}: MODEL_VENDOR_ROUTES declares ${declared} routes but ${routes.length} were read`);
  if (routes.length === 0) throw new Error(`${file}: no routes read from MODEL_VENDOR_ROUTES`);
  const anthropic = /if \(vendor === "(\w+)" \|\| vendor === "(\w+)"\) \{\s*const apiKey = options\.apiKey \?\? \(?env\.([A-Z0-9_]+)/.exec(modelsSource);
  if (!anthropic) throw new Error(`${file}: the Anthropic branch of createProviderFromModel was not found`);
  for (const prefix of [anthropic[1], anthropic[2]]) routes.push({ prefix, baseUrl: "https://api.anthropic.com/v1", keyEnv: anthropic[3], wire: "anthropic-messages" });
  // Bedrock signs with an AWS key pair (or takes a Bedrock API key), so its row names the variables in prose.
  const bedrock = /if \(vendor === "(\w+)"\) return createBedrockProviderFromModel\(/.exec(modelsSource);
  if (bedrock) {
    routes.push({
      prefix: bedrock[1],
      baseUrl: "https://bedrock-runtime.<region>.amazonaws.com",
      keyEnv: "AWS_ACCESS_KEY_ID",
      keyText: "`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, or `AWS_BEARER_TOKEN_BEDROCK`",
      wire: "bedrock-converse"
    });
  }
  return routes.sort((a, b) => a.prefix.localeCompare(b.prefix));
}

/**
 * The native-protocol prefixes (`cohere:`, `watsonx:`, ...) from @omega/core's NATIVE_PROTOCOL_VENDOR_INFO,
 * as rows of the same table: the vendor's own API, its default root, and the variables it needs.
 */
export function nativeVendorRoutes(core) {
  const infos = core.NATIVE_PROTOCOL_VENDOR_INFO;
  if (!Array.isArray(infos)) throw new Error("@omega/core: NATIVE_PROTOCOL_VENDOR_INFO not found; build packages/core first");
  return infos.map((info) => {
    if (info.requiredEnv.length === 0 || info.requiredEnv.some((group) => group.length === 0)) {
      throw new Error(`@omega/core: native vendor ${info.vendor} reads no variable for one of its requirements`);
    }
    return {
      prefix: info.vendor,
      wireLabel: info.wire,
      baseUrl: info.defaultBaseUrl,
      keyCell: info.requiredEnv.map((group) => group.map((name) => inlineCode(name)).join(" or ")).join(" and "),
      optionalEnv: info.optionalEnv
    };
  });
}

/** MODELS and MODEL_KEY_ENV from examples/docs/_shared/models.ts. */
export function docsModels(modelsTs) {
  const file = "examples/docs/_shared/models.ts";
  const pairs = (body) => Object.fromEntries([...body.matchAll(/^\s*(\w+):\s*"([^"]+)"/gm)].map((match) => [match[1], match[2]]));
  const models = pairs(objectEntries(modelsTs, "export const MODELS", file));
  const keys = pairs(objectEntries(modelsTs, "export const MODEL_KEY_ENV", file, "Object.freeze({"));
  if (Object.keys(models).length === 0 || Object.keys(keys).length === 0) throw new Error(`${file}: MODELS or MODEL_KEY_ENV is empty`);
  // The Bedrock ids sit apart from MODELS (no single key variable); the Claude one is the example.
  if (modelsTs.includes("export const BEDROCK_MODELS") && models.bedrock === undefined) {
    const claude = pairs(objectEntries(modelsTs, "export const BEDROCK_MODELS", file, "Object.freeze({")).claude;
    if (claude !== undefined) models.bedrock = claude;
  }
  return { models, keys };
}

/** `a`, `a and b`, `a, b and c`. */
const listOf = (items) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

const WIRE = {
  "openai-responses": "OpenAI Responses API",
  "openai-compatible": "Chat Completions (OpenAI-compatible)",
  "anthropic-messages": "Anthropic Messages API",
  "bedrock-converse": "Amazon Bedrock Converse (SigV4-signed)"
};

export function providersPage(routes, { models, keys }, native = []) {
  const lines = header(
    "Model prefixes and API keys",
    "The `vendor:` prefixes `createProviderFromModel` routes. With `runAgent` and no `providers`, a `vendor:model` string builds its provider, which reads the key from the variable below. Everywhere else, pass the provider in `providers` and set the agent's `model` to its `id`."
  );
  lines.push("| Prefix | Wire format | Base URL | Key variable | Example model id |", "| --- | --- | --- | --- | --- |");
  for (const route of routes) {
    if (!WIRE[route.wire]) throw new Error(`models.ts: unknown route kind ${route.wire}`);
  }
  const rows = [
    ...routes.map((route) => ({ prefix: route.prefix, wire: WIRE[route.wire], baseUrl: inlineCode(route.baseUrl), key: route.keyText ?? inlineCode(route.keyEnv) })),
    ...native.map((route) => ({ prefix: route.prefix, wire: route.wireLabel, baseUrl: route.baseUrl ? inlineCode(route.baseUrl) : "from the credential", key: route.keyCell }))
  ].sort((a, b) => a.prefix.localeCompare(b.prefix));
  for (const row of rows) {
    const example = models[row.prefix] ? inlineCode(models[row.prefix]) : "";
    lines.push(`| ${inlineCode(`${row.prefix}:`)} | ${tableCell(row.wire)} | ${row.baseUrl} | ${row.key} | ${example} |`);
  }
  lines.push("", "`createProviderFromModel` sends a model string with no `vendor:` prefix to OpenAI. `runAgent` calls it only for a string that has a prefix; any other string must be the `id` of a provider in `providers`.");
  if (native.length > 0) {
    const optional = native.flatMap((route) => route.optionalEnv.map((name) => `${inlineCode(name)} (${inlineCode(`${route.prefix}:`)})`));
    lines.push(
      "",
      `${listOf(native.map((route) => inlineCode(`${route.prefix}:`)))} speak the vendor's own API, not Chat Completions. Variables joined by "and" must all be set; of those joined by "or", the first set one is read, and \`apiKey\` stands in for the first.${optional.length > 0 ? ` Also read when set: ${optional.join(", ")}.` : ""}`
    );
  }
  lines.push("");
  lines.push("## Not prefixes", "", "| Model | How to use it |", "| --- | --- |");
  lines.push("| `echo` | Built in: every app registers it. It answers `Echo: <the last user message>` with no key and no network, and an agent that names no `model` gets it. `echoModel(id)` from `@omega/core` gives it another id. |");
  if (models.vertex && keys.vertex) {
    lines.push(
      `| Vertex AI (${inlineCode(models.vertex)}) | Build the provider with \`createVertexGeminiProvider\` from \`@omega/core\`: a service-account key (\`serviceAccount\`) or a \`tokenSource\`, plus \`project\` and \`location\`. The recipes read the key file named by ${inlineCode(keys.vertex)}. |`
    );
  }
  lines.push("| Any OpenAI-compatible server (Ollama, LM Studio, vLLM, a LiteLLM proxy) | Build the provider with `chatCompletionsModel` from `@omega/core`, with the server's `baseUrl` and `model`. |");
  lines.push("| Ollama through its own API (`/api/chat`), to set the context window, thinking or keep-alive | Build the provider with `createOllamaChatProvider` from `@omega/core`, with `model` and, for a server elsewhere, `baseUrl`. |", "");
  return lines.join("\n");
}

// ── options-*.md ──────────────────────────────────────────────────────────────────────────────────

function fieldName(field) {
  if (typeof field === "string") return field;
  if (field && typeof field.name === "string") return field.from ? `${field.name} (from ${field.from})` : field.name;
  throw new Error(`options-types.json: a field is neither a name nor { name }: ${JSON.stringify(field)}`);
}

export function optionsPage(types, { title, lead }) {
  const lines = header(title, lead);
  for (const type of [...types].sort((a, b) => a.name.localeCompare(b.name) || String(a.id).localeCompare(String(b.id)))) {
    lines.push(`## ${type.id ?? type.name}`, "");
    const facts = [`Import from ${inlineCode(type.module ?? "(not exported)")}`];
    if (type.declaredIn) facts.push(`declared in ${inlineCode(type.declaredIn)}`);
    if (type.reachedFrom) facts.push(`reached from ${inlineCode(type.reachedFrom)}`);
    lines.push(`${facts.join("; ")}.`, "");
    const fields = (type.fields ?? []).map(fieldName);
    lines.push(fields.length > 0 ? `Fields: ${fields.map((name) => inlineCode(name)).join(", ")}.` : "No fields.", "");
  }
  return lines.join("\n");
}

// ── main ──────────────────────────────────────────────────────────────────────────────────────────

export function buildOutputs(omegaCore) {
  const options = readJson("scripts/docs/options-types.json");
  if (!Array.isArray(options.types) || options.types.length === 0) throw new Error("options-types.json has no `types`");
  const memory = options.types.filter((type) => type.module === "@omega/memory");
  const core = options.types.filter((type) => type.module !== "@omega/memory");
  const optionsLead = (pkg) =>
    `Every public option type of ${pkg} that the docs require a fields table for, with its field names. For each field's type, default and meaning, open the type's fields table in the docs, or its declaration.`;
  return {
    "sdk-exports.md": sdkExportsPage(readJson("scripts/docs/sdk-reference.exports.json"), readJson("scripts/docs/sdk-ee-exports.json")),
    "providers.md": providersPage(vendorRoutes(read("packages/core/src/models.ts")), docsModels(read("examples/docs/_shared/models.ts")), nativeVendorRoutes(omegaCore)),
    "options-core.md": optionsPage(core, { title: "Option types: `@omega/core` and `@omega/sdk`", lead: optionsLead("`@omega/core` and `@omega/sdk`") }),
    "options-memory.md": optionsPage(memory, { title: "Option types: `@omega/memory`", lead: optionsLead("`@omega/memory`") })
  };
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseGeneratorArgs(argv);
  const core = await import("@omega/core");
  const outputs = Object.entries(buildOutputs(core)).map(([name, content]) => writeOutput(path.join(OUT_DIR, name), content, { check: args.check }));
  finishOutputs(SCRIPT, outputs, args, `${outputs.length} reference file(s) for skills/omega-core`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
