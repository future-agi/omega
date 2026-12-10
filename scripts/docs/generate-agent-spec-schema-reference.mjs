#!/usr/bin/env node
/**
 * Generate docs/public-docs/reference/agent-spec-schema.md from the published AgentSpec JSON Schema.
 *
 *   node scripts/docs/generate-agent-spec-schema-reference.mjs            # write the page
 *   node scripts/docs/generate-agent-spec-schema-reference.mjs --check    # exit 1 if the page is stale
 *
 * Source: schemas/agent-spec.schema.json, the file `omega schema agent-spec` prints. The core test
 * packages/core/src/schema.test.ts keeps that file equal to `omegaAgentSpecSchema` in
 * packages/core/src/schema.ts, so the tables here follow the schema without anyone copying it.
 *
 * The page also states facts about how the schema and the runtime validator relate. The script checks
 * each one before it writes, and exits 1 without writing when one no longer holds:
 *   - the runtime validator behind `omega validate` (validateAgentSpec, from packages/core/dist) passes
 *     a top-level field the schema does not list, and reports it as a warning;
 *   - it still rejects a spec that is missing a required field;
 *   - it warns about none of the schema's own top-level properties, so the two agree on the field list.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT, finishOutputs, generatedBanner, inlineCode, parseGeneratorArgs, tableCell, writeOutput } from "./lib.mjs";

const SCRIPT = "generate-agent-spec-schema-reference.mjs";
const PAGE = path.join(REPO_ROOT, "docs", "public-docs", "reference", "agent-spec-schema.md");
const SCHEMA_FILE = path.join(REPO_ROOT, "schemas", "agent-spec.schema.json");
const CORE_ENTRY = path.join(REPO_ROOT, "packages", "core", "dist", "index.js");
const EXAMPLE = "examples/cookbook/03-cli-spec-agent/agent/omega.agent.json";


let DEFS = {};

/** A short type label for one schema node. Enumerations are spelled out; object definitions link to their table. */
export function typeLabel(node, defs = DEFS) {
  if (node === undefined) return "any";
  if (node.$ref) {
    const target = defs[refName(node.$ref)];
    if (target && Array.isArray(target.enum)) return typeLabel(target, defs);
    if (target && target.type === "object" && !target.properties) return "JSON object";
    return refLink(node.$ref);
  }
  if (Array.isArray(node.enum)) return node.enum.map((value) => inlineCode(JSON.stringify(value).replace(/^"|"$/g, ""))).join(", ");
  if (node.const !== undefined) return inlineCode(JSON.stringify(node.const).replace(/^"|"$/g, ""));
  if (node.type === "array") return `array of ${typeLabel(node.items, defs)}`;
  if (node.type === "object" && node.additionalProperties && typeof node.additionalProperties === "object") {
    return `object of ${typeLabel(node.additionalProperties, defs)}`;
  }
  if (Array.isArray(node.oneOf)) return "any JSON value";
  if (Array.isArray(node.anyOf)) return node.anyOf.map((option) => typeLabel(option, defs)).join(" or ");
  return node.type ?? "any";
}

function refName(ref) {
  return ref.replace("#/$defs/", "");
}

function refLink(ref) {
  const name = refName(ref);
  return `[${name}](#${name.toLowerCase()})`;
}

/** Constraints worth stating: length, bounds, uniqueness, closed objects. */
export function constraints(node) {
  const out = [];
  if (node === undefined) return "";
  if (node.minLength !== undefined) out.push(node.minLength === 1 ? "non-empty" : `at least ${node.minLength} characters`);
  if (node.minimum !== undefined && node.maximum !== undefined) out.push(`${node.minimum} to ${node.maximum}`);
  else if (node.minimum !== undefined) out.push(`at least ${node.minimum}`);
  else if (node.maximum !== undefined) out.push(`at most ${node.maximum}`);
  if (node.uniqueItems) out.push("no duplicates");
  return out.join("; ");
}

function propertiesTable(objectNode) {
  const required = new Set(objectNode.required ?? []);
  const rows = Object.entries(objectNode.properties ?? {}).map(([name, node]) => {
    const kind = node.type === "integer" ? "integer" : typeLabel(node);
    return `| ${inlineCode(name)} | ${tableCell(kind)} | ${required.has(name) ? "yes" : "no"} | ${tableCell(constraints(node))} |`;
  });
  return ["| Field | Type | Required | Constraints |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

async function checkFacts(schema) {
  const problems = [];
  const properties = Object.keys(schema.properties ?? {});
  if (schema.additionalProperties !== false) problems.push("the schema no longer sets additionalProperties: false at the top level");
  const { validateAgentSpec } = await import(pathToFileURL(CORE_ENTRY).href);
  const base = { id: "a", name: "A", instructions: "Answer.", model: "echo" };
  const loose = validateAgentSpec({ ...base, notInTheSchema: true });
  if (!loose.ok) problems.push("validateAgentSpec now rejects an unknown top-level field; rewrite the 'Schema and omega validate' section");
  if (!(loose.warnings ?? []).some((warning) => warning.path === "$.notInTheSchema")) {
    problems.push("validateAgentSpec no longer warns about an unknown top-level field; rewrite the 'Schema and omega validate' section");
  }
  const missing = validateAgentSpec({ id: "a" });
  if (missing.ok) problems.push("validateAgentSpec accepted a spec with no name, instructions or model");
  const listed = validateAgentSpec({ ...Object.fromEntries(properties.map((field) => [field, undefined])), tools: [] });
  for (const warning of listed.warnings ?? []) problems.push(`validateAgentSpec warns about ${warning.path}, which the schema lists`);
  const toolless = validateAgentSpec(base);
  if (!toolless.ok || !(toolless.warnings ?? []).some((warning) => warning.path === "$.tools")) {
    problems.push("validateAgentSpec no longer warns about a spec with no tools key; rewrite the 'Schema and omega validate' section");
  }
  const allTools = validateAgentSpec({ ...base, tools: "all" });
  if (!allTools.ok || (allTools.warnings ?? []).length > 0) {
    problems.push("validateAgentSpec no longer accepts tools: \"all\" without a warning; rewrite the 'Schema and omega validate' section");
  }
  return problems;
}

function renderPage(schema) {
  const defs = schema.$defs ?? {};
  DEFS = defs;
  const out = [];
  out.push("# AgentSpec schema", "");
  out.push(generatedBanner(SCRIPT, "The tables come from `schemas/agent-spec.schema.json`."), "");
  out.push(
    `An \`AgentSpec\` is the portable, JSON form of an agent: the \`omega.agent.json\` file that \`omega init\` scaffolds and \`omega validate\`, \`omega run\`, \`omega eval\` and \`omega contract\` read. This page is the field-by-field schema. What each field does at run time is in [Agents](../components/agents.md#options).`,
    ""
  );
  out.push(
    `The schema is JSON Schema draft 2020-12 (${inlineCode(schema.$schema)}), with the id ${inlineCode(schema.$id)}. Get it from the CLI with \`omega schema agent-spec\` (add \`--out <file>\` to write it), or read the committed copy, [\`schemas/agent-spec.schema.json\`](../../../schemas/agent-spec.schema.json). The core test \`packages/core/src/schema.test.ts\` keeps that file equal to \`omegaAgentSpecSchema\` in \`packages/core/src/schema.ts\`. None of the properties carry a \`description\`, so field meanings live in the guide, not in the schema.`,
    ""
  );
  out.push("## Example", "");
  out.push(`The spec from [cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md), which its test validates, runs and evaluates on the echo model:`, "");
  out.push(`<!-- include: ${EXAMPLE} -->`, "```json", readFileSync(path.join(REPO_ROOT, EXAMPLE), "utf8").replace(/\s+$/, ""), "```", "");
  out.push("## Top-level fields", "");
  out.push(
    `Required: ${(schema.required ?? []).map((name) => inlineCode(name)).join(", ")}. The schema allows no other top-level fields (\`additionalProperties: false\`).`,
    ""
  );
  out.push(propertiesTable(schema), "");
  out.push("## Schema and omega validate", "");
  out.push(
    "An AgentSpec is checked in two places. Both know the same top-level fields, every field of the TypeScript type `AgentSpec`:",
    "",
    "- **The JSON Schema** (this page) is the strictest. It rejects any field it does not list, at the top level and in every closed nested object.",
    "- **The runtime validator** behind `omega validate`, `parseAgentSpec` and `assertAgentSpec` (`validateAgentSpec` in `packages/core/src/schema.ts`) checks the required fields, the types and the enums. It reports an unknown top-level field, for example a misspelled `\"handofs\"`, as a **warning**: `omega validate` prints it and lists it under `warnings` in `--json`, but the spec stays valid and the field has no effect at run time. It also warns, on `$.tools`, about a spec with neither `tools` nor `toolAccess`: a run of that agent alone offers it every registered tool, but an app or workflow run with more than one agent offers it none. `\"tools\": \"all\"` (which `parseAgentSpec` reads as `\"toolAccess\": \"all\"`) offers every registered tool in every run. It does not check `metadata`.",
    "",
    "So a strict schema check in CI and `omega validate` accept the same fields; the schema also fails a spec on a field it does not know, where `omega validate` only warns.",
    ""
  );
  const objectDefs = Object.entries(defs).filter(([, node]) => node.type === "object" && node.properties);
  const enumDefs = Object.entries(defs).filter(([, node]) => Array.isArray(node.enum));
  out.push("## Nested objects", "");
  out.push("Every nested object below is closed (`additionalProperties: false`), unless it says otherwise. The schema only checks shape: some values it accepts do not work at run time. The [Agents limits](../components/agents.md#limits) say which.", "");
  for (const [name, node] of objectDefs) {
    out.push(`### ${name}`, "");
    if (node.additionalProperties !== false) out.push("This object allows other fields.", "");
    out.push(propertiesTable(node), "");
  }
  out.push("## Enumerations", "");
  out.push("| Name | Values |", "| --- | --- |");
  for (const [name, node] of enumDefs) out.push(`| ${inlineCode(name)} | ${tableCell(node.enum.map((value) => inlineCode(value)).join(", "))} |`);
  out.push("");
  out.push("The tables above spell these values out where a field uses them. A \"JSON object\" (`JsonObject` in the schema) is an object whose values are any JSON value.", "");
  out.push("## Related", "");
  out.push(
    "- [Agents and specs](../components/agents.md): what each field does, the `omega init` scaffold, and the release contract.",
    "- [CLI reference: `omega schema`](cli.md#omega-schema) and [`omega validate`](cli.md#omega-validate).",
    "- [Exit codes](exit-codes.md#build-run-and-evaluate-an-agent-spec) for `validate`, `run`, `eval` and `contract`.",
    ""
  );
  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
}

async function main() {
  const options = parseGeneratorArgs(process.argv.slice(2));
  for (const required of [SCHEMA_FILE, CORE_ENTRY]) {
    if (!existsSync(required)) {
      process.stderr.write(`${SCRIPT}: ${path.relative(REPO_ROOT, required)} is missing${required === CORE_ENTRY ? "; run pnpm build first" : ""}\n`);
      process.exit(2);
    }
  }
  const schema = JSON.parse(readFileSync(SCHEMA_FILE, "utf8"));
  const problems = await checkFacts(schema);
  if (problems.length > 0) {
    process.stderr.write(`${SCRIPT}: the page's statements no longer hold:\n  ${problems.join("\n  ")}\n`);
    process.exitCode = 1;
    return;
  }
  const outputs = [writeOutput(PAGE, renderPage(schema), options)];
  finishOutputs(SCRIPT, outputs, options, `${Object.keys(schema.properties ?? {}).length} top-level fields, ${Object.keys(schema.$defs ?? {}).length} definitions`);
}

if (process.argv[1]?.endsWith(SCRIPT)) await main();
