/**
 * @module emit/ai-catalog
 *
 * `.well-known/ai-catalog.json` (docs spec A4.6 item 3, A4-CR3.12, AR-28): one file that
 * tells an agent every machine-readable thing this build wrote, in the shape Cloudflare
 * serves (`specVersion` "1.0", `host`, `entries[]` with `identifier`, `displayName`, `type`,
 * `url`, `description`, `tags` and `representativeQueries`), plus `doc-version`.
 *
 * It lists only files this build actually wrote (the agent outputs record each one, see
 * emit/_agent.mjs), so it runs after them: the llms files, OMEGA-RULES.md, both skills
 * indexes, the JSON API, the published schemas, and the docs MCP setup page's twin when
 * the site has one. `host.identifier` is `did:web:<host>[:<path>]` under an absolute
 * `--base-url`, otherwise `urn:air:omega-docs`; entry identifiers are
 * `urn:air:<host or omega-docs>:<kind>:<name>`. URLs are relative to this file, or absolute.
 *
 * The two representative queries per entry are written here by hand, from the kinds of
 * question the docs' agent question set asks, until that set exists as data.
 */

import { agentContext } from "./_agent.mjs";
import { assertShape } from "./_shapes.mjs";
import { siteHref } from "./_urls.mjs";

export const CATALOG = ".well-known/ai-catalog.json";

/** The catalog entries this module knows, in the order they are listed: [file, kind, name, type, title, description, tags, queries]. */
const KNOWN = [
  ["llms.txt", "docs", "llms-txt", "text/plain", "Omega docs index (llms.txt)", "The site index by section, with the rules for coding agents: every page reachable from it, one line each here or in its section's index.", ["llms.txt"], ["How do I run an Omega agent without an API key?", "Which page explains tools in Omega?"]],
  ["llms-small.txt", "docs", "llms-small", "text/plain", "Omega docs essentials (llms-small.txt)", "Concepts, core components, the ways to run an agent and the error index, in one file.", ["llms.txt", "essentials"], ["What is the difference between runAgent and createOmega?", "What does Omega record for a governed tool call?"]],
  ["llms-full.txt", "docs", "llms-full", "text/plain", "Every Omega docs page (llms-full.txt)", "Every page of the site as Markdown, in sidebar order; split by section when large.", ["llms.txt", "full-text"], ["What is the default of maxTurns?", "How do I cancel a run?"]],
  ["llms-map.txt", "docs", "llms-map", "text/plain", "Omega docs map (llms-map.txt)", "Every page with its sections, linked to the Markdown twins.", ["llms.txt", "map"], ["Which section documents approvals?", "Where is the retry schedule for model calls described?"]],
  ["OMEGA-RULES.md", "docs", "rules", "text/markdown", "Omega rules for coding agents", "Rules and the most-used signatures, sized for a system prompt.", ["rules", "coding-agents"], ["Which API runs one agent once?", "How should a coding agent choose a model provider in Omega?"]],
  [".well-known/skills/index.json", "skills", "index", "application/json", "Omega agent skills", "The agent skills this repository publishes, with their files.", ["agent-skills"], ["What agent skills does Omega publish?", "Where do I get the Omega core skill?"]],
  [".well-known/agent-skills/index.json", "skills", "discovery", "application/agent-skills+json", "Omega agent skills (discovery 0.2.0)", "The agent skills with a digest per artifact, in the agentskills.io discovery format.", ["agent-skills"], ["Which Omega skills can I install?", "Is my copy of the Omega skill current?"]],
  ["api/pages.json", "api", "pages", "application/json", "Omega docs pages (JSON)", "Every page with its section, type, evidence, headings and canonical URL.", ["api", "json"], ["Which Omega docs pages need a hosted server?", "Which pages have tested examples?"]],
  ["api/symbols.json", "api", "symbols", "application/json", "Omega API symbols (JSON)", "Every documented export and the reference anchor that documents it.", ["api", "json", "reference"], ["Where is runAgent documented?", "Which exports are part of the Omega SDK surface?"]],
  ["api/options/index.json", "api", "options", "application/json", "Omega option types (JSON)", "Every public options type, each with its fields table as JSON.", ["api", "json", "options"], ["Which options does RunAgentOptions take?", "Which providers honour reasoningEffort?"]],
  ["api/examples.json", "api", "examples", "application/json", "Omega tested examples (JSON)", "Every file the docs include, its test, its CI runner and the pages that show it.", ["api", "json", "examples"], ["Which tested file shows an agent calling a tool?", "Did the example on this page pass in CI?"]],
  ["api/errors.json", "api", "errors", "application/json", "Omega errors (JSON)", "Error classes and codes, and the exact error messages the troubleshooting pages are keyed by.", ["api", "json", "errors"], ["What does Unknown model vendor mean?", "How do I fix No provider is registered for model?"]]
];

/** The catalog for one build (only entries whose file the build wrote). */
export function aiCatalog(site) {
  const context = agentContext(site);
  const { baseUrl = "" } = site.config;
  const written = site.result.agentOutputs?.files ?? {};
  const absolute = /^https?:\/\/([^/]+)(\/.*)?$/i.exec(baseUrl);
  const hostName = absolute ? absolute[1].toLowerCase() : "omega-docs";
  const identifier = absolute
    ? `did:web:${[absolute[1].toLowerCase().replace(/:/g, "%3A"), ...(absolute[2] ?? "").split("/").filter(Boolean).map(encodeURIComponent)].join(":")}`
    : "urn:air:omega-docs";
  const url = (target) => siteHref(CATALOG, target, baseUrl);
  const entry = (kind, name, type, displayName, target, description, tags, representativeQueries) => ({
    identifier: `urn:air:${hostName}:${kind}:${name}`,
    displayName,
    type,
    url: url(target),
    description,
    tags: ["omega", ...tags],
    representativeQueries
  });

  const entries = [];
  for (const [file, kind, name, type, title, description, tags, queries] of KNOWN) {
    if (Object.hasOwn(written, file)) entries.push(entry(kind, name, type, title, file, description, tags, queries));
  }
  const setup = context.findPage("get-started/coding-agents");
  if (setup) {
    entries.push(
      entry("mcp", "setup", "text/markdown", "Set up the Omega docs MCP server", `${setup.slug}.md`, "How to run the local docs MCP server over your own checkout, with a config for each coding agent.", ["mcp", "coding-agents"], [
        "How do I search the Omega docs from my coding agent?",
        "How do I add the Omega docs MCP server to Claude Code?"
      ])
    );
  }
  for (const file of Object.keys(written).filter((name) => /^schemas\/[^/]+\.schema\.json$/.test(name)).sort()) {
    const kind = file.slice("schemas/".length, -".schema.json".length);
    entries.push(
      entry("schema", kind, "application/schema+json", `Omega ${kind} JSON Schema`, file, `The JSON Schema that \`omega schema ${kind}\` prints.`, ["json-schema"], [
        `What fields does an Omega ${kind} document have?`,
        `How do I validate an Omega ${kind} file?`
      ])
    );
  }
  return {
    specVersion: "1.0",
    "doc-version": context.docVersion,
    host: { displayName: site.shell.siteTitle, identifier, documentationUrl: url("index.html") },
    entries
  };
}

export const emitter = {
  name: "ai-catalog",
  order: 78,
  async emit(site) {
    const catalog = aiCatalog(site);
    assertShape(CATALOG, catalog);
    const text = `${JSON.stringify(catalog, null, 2)}\n`;
    agentContext(site).record(CATALOG, text);
    await site.writeFile(CATALOG, text);
  }
};
