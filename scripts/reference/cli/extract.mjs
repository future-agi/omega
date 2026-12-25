#!/usr/bin/env node
/**
 * CLI extractor (Lane B): every command family of `omega`, plus the binaries of the public adapter and
 * harness packages, as reference-model shards.
 *
 *   node scripts/reference/cli/extract.mjs --out <dir> [--check]       (after `pnpm build`)
 *
 * The help comes from the BUILT CLI, captured by scripts/docs/generate-cli-reference.mjs
 * (captureOmegaHelp: sandboxed HOME and cwd, no inherited environment, 20 s timeout, OMEGA_OFFLINE=1)
 * so the reference cannot drift from what the binary prints. Exit codes come from the cases in
 * scripts/docs/generate-exit-codes-reference.mjs, which RUNS each command and asserts its code. EE and
 * experimental badges come from the same JSON files as docs/public-docs/reference/cli.md.
 */
import { cmp } from "./shard-io.mjs";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { captureOmegaHelp, eeFor, experimentalFor, runCli } from "../../docs/generate-cli-reference.mjs";
import { COMMAND_EXIT_CODES, SECTIONS } from "../../docs/generate-exit-codes-reference.mjs";
import { readDataFile, REPO_ROOT } from "../../docs/lib.mjs";
import { localEndpoints } from "../http/extract.mjs";
import { readBinaries } from "./binaries.mjs";
import { asSentence, firstSentence, parseFamily } from "./command-model.mjs";
import { envNames, proseToMarkdown, summaryFor } from "./doc-markdown.mjs";
import { sha16 } from "./hash.mjs";
import { coverage, gitCommit, writeShards } from "./shard-io.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENV_PAGE = "/docs/omega/reference/env";
const EXIT_PAGE = "/docs/omega/reference/exit-codes";
const SUMMARY_GAP = /^\s*omega\s+(\S+)(.*?)\s{3,}(\S.*)$/;
const COMPLETIONS_MODULE = path.join(REPO_ROOT, "packages", "cli", "dist", "completions-templates.js");
const REFERENCE_DOCS_DIR = path.join(REPO_ROOT, "scripts", "docs", "cli-reference-docs");

/**
 * The one-line summaries of the shell completion spec (packages/cli/src/completions-templates.ts), by
 * every spelling of a command: { summary, flags: Map<flag, summary>, subcommands: Map<name, summary> }.
 * They are the fallback lede for a family whose --help has no `omega <cmd> — <sentence>` title line,
 * and the fallback description of a flag the help prints without one.
 */
export async function completionSummaries(file = COMPLETIONS_MODULE) {
  const out = new Map();
  if (!existsSync(file)) return out;
  const { COMPLETION_SPEC } = await import(pathToFileURL(file).href);
  for (const command of COMPLETION_SPEC?.commands ?? []) {
    const entry = {
      summary: command.summary,
      flags: new Map((command.flags ?? []).map((flag) => [flag.name, flag.summary])),
      subcommands: new Map((command.subcommands ?? []).map((sub) => [sub.name, sub.summary]))
    };
    for (const name of [command.name, ...(command.aliases ?? [])]) if (!out.has(name)) out.set(name, entry);
  }
  return out;
}

/** Give a flag with no description the completion spec's summary for it. */
function fillFlagDocs(flags, summaries) {
  for (const flag of flags) {
    if (flag.doc) continue;
    const text = [flag.name, ...(flag.aliases ?? [])].map((name) => summaries.get(name)).find(Boolean);
    if (text) flag.doc = { summary: asSentence(text), markdown: asSentence(text) };
  }
}

/**
 * The authored descriptions in scripts/docs/cli-reference-docs/: one file per command (`eval.json` for
 * `omega eval`, `agent-harness.json` for that binary) and `_shared.json` for flags that mean the same on
 * every command. They fill what the help screen does not say: a subcommand's one-line summary, a flag's
 * description and default, an argument's description. The help screen wins when it says something.
 *
 *   { "subcommands": { "task get": "Get one task." },
 *     "flags": { "--provider": { "summary": "The model provider.", "default": "echo" }, "--json": "Print JSON." },
 *     "arguments": { "taskId": "The task's id." },
 *     "subcommandFlags": { "task get": { "--history-length": "..." } },      (a flag that means something else there)
 *     "subcommandArguments": { "push set": { "taskId": "..." } },
 *     "description": "Markdown." }
 *
 * `description` replaces the prose of the help screen as the command's description, for a command whose
 * help is an operator's reference rather than an introduction (`omega chat`); the help itself is unchanged.
 * A value is a sentence, or `{ summary?, default?, env? }`. A key that matches nothing in the command is
 * reported (`stale-reference-doc`), so a renamed flag cannot leave a description behind. Flags that
 * several commands share with the same meaning live in a group file (`_model-provider.json`), which a
 * command lists in `"include"`; `_shared.json` covers flags that take no value and mean the same
 * everywhere (`--json`).
 */
export function readReferenceDocs(dir = REFERENCE_DOCS_DIR) {
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    out.set(file.replace(/\.json$/, ""), JSON.parse(readFileSync(path.join(dir, file), "utf8")));
  }
  return out;
}

function entryOf(value) {
  if (value === undefined) return undefined;
  return typeof value === "string" ? { summary: value } : value;
}

function docOf(summary) {
  const text = asSentence(summary);
  return { summary: firstSentence(text), markdown: text };
}

/**
 * Fill `cli` (a command and its subcommands) from the authored entries of one command. Returns the keys
 * that matched nothing, as "<section> <key>" strings.
 */
export function applyReferenceDocs(cli, data = {}, shared = {}, groups = []) {
  const groupFlags = Object.assign({}, ...groups.map((group) => group.flags ?? {}));
  const used = new Set();
  const take = (section, key, value) => {
    if (value !== undefined) used.add(`${section}\u0000${key}`);
    return entryOf(value);
  };
  const visit = (command, rel) => {
    for (const flag of command.flags ?? []) {
      const names = [flag.name, ...(flag.aliases ?? [])];
      const scoped = rel && data.subcommandFlags?.[rel];
      let entry;
      for (const name of names) {
        entry ??= take(`subcommandFlags ${rel}`, name, scoped?.[name]) ?? take("flags", name, data.flags?.[name]) ?? entryOf(groupFlags[name]);
      }
      if (!entry && flag.value === undefined) for (const name of names) entry ??= take("shared", name, shared.flags?.[name]);
      if (!entry) continue;
      if (entry.summary && !flag.doc) flag.doc = docOf(entry.summary);
      if (entry.default !== undefined && flag.default === undefined) flag.default = String(entry.default);
      if (entry.env !== undefined && flag.env === undefined) flag.env = entry.env;
    }
    for (const arg of command.arguments ?? []) {
      const scoped = rel && data.subcommandArguments?.[rel];
      const entry = take(`subcommandArguments ${rel}`, arg.name, scoped?.[arg.name]) ?? take("arguments", arg.name, data.arguments?.[arg.name]);
      if (arg.doc) continue;
      if (entry?.summary) arg.doc = docOf(entry.summary);
      if (entry?.default !== undefined && arg.default === undefined) arg.default = String(entry.default);
    }
    for (const sub of command.subcommands ?? []) {
      const subRel = sub.path.split(" ").slice(cli.path.split(" ").length).join(" ");
      // Matching is independent of precedence: a help-provided summary does not make an authored key stale.
      const entry = take("subcommands", subRel, data.subcommands?.[subRel]);
      // A note shared by every command of a placeholder line (`<models|run|bench>`) gives way to an authored one.
      if (!sub.doc || sub.docFromPlaceholder) {
        if (entry?.summary) sub.doc = docOf(entry.summary);
      }
      visit(sub, subRel);
    }
  };
  visit(cli, "");
  const stale = [];
  for (const section of ["subcommands", "flags", "arguments"]) {
    for (const key of Object.keys(data[section] ?? {})) if (!used.has(`${section}\u0000${key}`)) stale.push(`${section} ${key}`);
  }
  for (const section of ["subcommandFlags", "subcommandArguments"]) {
    for (const [rel, entries] of Object.entries(data[section] ?? {})) {
      for (const key of Object.keys(entries)) if (!used.has(`${section} ${rel}\u0000${key}`)) stale.push(`${section} ${rel} ${key}`);
    }
  }
  return stale;
}

/** The authored entries of one command, with the group files it includes. */
function referenceDocsFor(referenceDocs, name) {
  const data = referenceDocs.get(name) ?? {};
  return { data, shared: referenceDocs.get("_shared") ?? {}, groups: (data.include ?? []).map((group) => referenceDocs.get(group) ?? {}) };
}

/**
 * Give a flag with no description the note printed beside a bare usage line that names only that flag:
 *   omega login --reuse       reuse the login Claude Code already saved (read-only)
 */
function fillFlagNotes(flags, notes) {
  for (const note of notes) {
    if (!note.bare || note.flags?.length !== 1 || note.args) continue;
    const flag = flags.find((f) => f.name === note.flags[0] || (f.aliases ?? []).includes(note.flags[0]));
    if (flag && !flag.doc) flag.doc = docOf(note.note);
  }
}

/** Give a subcommand with no description the completion spec's summary for it. */
function fillSubcommandDocs(subcommands, summaries) {
  for (const sub of subcommands) {
    if (sub.doc) continue;
    const text = summaries.get(sub.path.split(" ").pop());
    if (text) sub.doc = docOf(text);
  }
}

function allSubcommands(list) {
  return list.flatMap((sub) => [sub, ...allSubcommands(sub.subcommands ?? [])]);
}

function sourceBlock(repoRoot, commit) {
  return { id: "omega", repo: "future-agi/omega", commit, publicSourceLinks: false, generator: { name: "scripts/reference/cli", version: "1", tool: "omega-cli-help" } };
}

/**
 * One row per exit code of a command: the authored sentence for the command as a whole
 * (COMMAND_EXIT_CODES in scripts/docs/generate-exit-codes-reference.mjs), for every code a case proves
 * and every code the authored list adds. A case's own `meaning` describes what that one case checked;
 * it is used only when no sentence was written, and `missing` names the code so the extractor reports it.
 */
export function exitCodeRows(cases, authored = {}) {
  const codes = new Set(Object.keys(authored).map(Number));
  for (const c of cases) if (!c.hidden) codes.add(c.expect);
  const missing = [];
  const rows = [...codes].sort((a, b) => a - b).map((code) => {
    if (authored[code]) return { code, meaning: authored[code] };
    missing.push(code);
    const fallback = cases.find((c) => !c.hidden && c.expect === code && c.meaning)?.meaning;
    return { code, ...(fallback ? { meaning: fallback } : {}) };
  });
  return Object.assign(rows, { missing });
}

function exitCodesFor(names, bin) {
  const cases = SECTIONS.flatMap((section) => section.cases).filter((c) => (bin ? c.bin === bin : !c.bin && names.includes(c.args[0])));
  return exitCodeRows(cases, COMMAND_EXIT_CODES[bin ?? names[0]]);
}

function exitDiagnostics(rows, symbol, command) {
  return (rows.missing ?? []).map((code) => ({ code: "exit-code-unauthored", message: `${command} exits ${code} in a case but COMMAND_EXIT_CODES has no sentence for it`, symbol }));
}

/** The reference names the commercial edition by its product name, not its repository ("omega-ee"). */
function publicEdition(text) {
  return String(text).replace(/\bomega-ee\b/g, "Omega Enterprise");
}

/** One-line summaries `omega --help` and `help --all` print beside a command ("omega setup   guided first-run ..."). */
function listingSummaries(...texts) {
  const out = new Map();
  for (const text of texts) {
    for (const line of text.split("\n")) {
      const m = SUMMARY_GAP.exec(line);
      if (m && !out.has(m[1])) out.set(m[1], m[3].trim());
    }
  }
  return out;
}

function docFor({ parsed, family, ee, experimental, summaryFallback, completionSummary, envText, description }) {
  const prose = proseToMarkdown(parsed.prose);
  const { title } = prose;
  // A note after the bare command ("omega doctor [--fix]   diagnose your setup") is the command's
  // description; a note after a bare line with one flag ("omega login --reuse   reuse ...") is that flag's.
  const own = parsed.notes.filter((n) => n.bare && !(n.flags?.length === 1 && !n.args)).map((n) => n.note.replace(/^\((.*)\)$/, "$1"));
  const paragraphs = [...own.map((n) => `${n.charAt(0).toUpperCase()}${n.slice(1)}${/[.!?]$/.test(n) ? "" : "."}`), ...prose.paragraphs.filter((p) => !/^Full reference:/.test(p))];
  // An authored description (scripts/docs/cli-reference-docs/<command>.json) replaces the help's prose.
  const blocks = description ? [String(description).trim()] : [...paragraphs];
  const notes = [];
  if (ee.family) notes.push(`**Needs Omega Enterprise.** ${publicEdition(ee.family)}`);
  for (const [sub, why] of Object.entries(ee.subcommands)) notes.push(`**Needs Omega Enterprise:** \`omega ${family.name} ${sub}\`. ${publicEdition(why)}`);
  for (const [flag, why] of Object.entries(ee.flags)) notes.push(`**Needs Omega Enterprise:** \`omega ${family.name} ${flag}\`. ${publicEdition(why)}`);
  if (experimental.family) notes.push(`**Experimental.** ${experimental.family}`);
  for (const [sub, why] of Object.entries(experimental.subcommands)) notes.push(`**Experimental:** \`omega ${family.name} ${sub}\`. ${why}`);
  // The lines printed beside each subcommand are that subcommand's summary in the model (command-model.mjs),
  // so they are not repeated here.
  if (notes.length > 0) blocks.push(notes.join("\n\n"));
  const env = envNames(envText);
  const links = [];
  if (env.length > 0) {
    blocks.push(`**Environment variables:** ${env.map((n) => `\`${n}\``).join(", ")}. See the [environment reference](${ENV_PAGE}).`);
    links.push({ text: "environment reference", href: ENV_PAGE });
  }
  // No title line: the completion spec's one-line summary says what the command is better than the
  // first paragraph of its help, which is often a stray heading ("Options:") or a detail about one flag.
  const rawSummary = title ? summaryFor({ title, paragraphs, fallback: summaryFallback }) : completionSummary ? asSentence(completionSummary) : summaryFor({ title, paragraphs, fallback: summaryFallback || (description ? String(description).trim() : "") });
  const summary = rawSummary.charAt(0).toUpperCase() + rawSummary.slice(1);
  const markdown = blocks.join("\n\n");
  return markdown || summary ? { ...(summary ? { summary } : {}), ...(markdown ? { markdown } : {}), ...(links.length ? { links } : {}) } : undefined;
}

function commandSymbol({ moduleId, slug, display, command, aliases, parsed, helpText, doc, exitCodes, edition, experimental, category, localEndpointsList, pkgId }) {
  const cli = {
    family: slug,
    path: command,
    ...(aliases.length ? { aliases } : {}),
    usage: parsed.usage,
    ...(parsed.subcommands.length ? { subcommands: parsed.subcommands } : {}),
    ...(parsed.arguments.length ? { arguments: parsed.arguments } : {}),
    flags: parsed.flags,
    ...(exitCodes.length ? { exitCodes } : {}),
    helpText,
    ...(localEndpointsList ? { localEndpoints: localEndpointsList } : {})
  };
  const sym = {
    id: `${pkgId}/${slug}/${slug}`,
    name: display,
    slug,
    kind: "command",
    module: moduleId,
    importPaths: [command, ...aliases.map((a) => command.replace(/\S+$/, a))],
    ...(doc ? { doc } : {}),
    cli,
    ...(edition ? { edition } : {}),
    ...(experimental ? { experimental: true } : {}),
    ...(category ? { category } : {}),
    hashes: { signature: sha16(cli.usage.join("\n")), doc: sha16((doc?.markdown ?? "").replace(/\s+/g, " ")) }
  };
  return sym;
}

/**
 * cli.md lists a terminal-UI family (chat, setup) by its `help --all` lines and does not run it. Its
 * `--help` prints a plain screen and starts no UI, so the reference captures it here, the same way and
 * with the same checks as any family's: it must exit 0, print text that names the command, create no
 * file in its scratch HOME or working directory, and finish within the timeout. Otherwise the family keeps
 * its `help --all` lines.
 */
async function captureInteractiveHelp({ scratchRoot, eeData, families, helpByFamily }) {
  for (const family of families) {
    if (!eeFor(eeData, family).interactive || helpByFamily.get(family.name)) continue;
    const run = await runCli(scratchRoot, `interactive-${family.name}`, [family.name, "--help"]);
    const printed = run.stdout.trim();
    const names = [family.name, family.dispatchName, ...family.aliases];
    const clean = run.status === 0 && !run.timedOut && run.createdInCwd.length === 0 && run.createdInHome.length === 0;
    if (clean && printed.length > 0 && names.some((name) => printed.includes(`omega ${name}`))) helpByFamily.set(family.name, printed);
  }
}

export async function buildOmegaShard({ repoRoot, commit, scratchRoot }) {
  const eeData = readDataFile("cli-ee-families.json");
  const experimentalData = readDataFile("cli-experimental-families.json");
  const capture = await captureOmegaHelp({ scratchRoot, eeData });
  const { shortHelp, helpAll, families, ordered, helpByFamily, reportFamilies } = capture;
  await captureInteractiveHelp({ scratchRoot, eeData, families: ordered, helpByFamily });
  const summaries = listingSummaries(shortHelp, helpAll);
  const completions = await completionSummaries();
  const referenceDocs = readReferenceDocs();
  const web = localEndpoints(repoRoot);
  const pkgId = "cli:omega";
  const diagnostics = [];
  const symbols = [];
  const modules = [{ id: `${pkgId}/index`, slug: "index", importPath: "omega", summary: "The omega command and its global flags.", symbolCount: 1 }];
  let flagMentions = 0;
  const unparsedAll = [];
  for (const family of ordered) {
    const names = [family.name, family.dispatchName, ...family.aliases];
    const ee = eeFor(eeData, family);
    const experimental = experimentalFor(experimentalData, family);
    // cli.md shows each family's `help --all` slice (family.usage); the reference parses the family's own
    // --help screen, which carries every flag, whenever the capture found it usable.
    const parsed = parseFamily(family, helpByFamily.get(family.name) || family.usage);
    flagMentions += parsed.flagMentions;
    for (const flag of parsed.unparsed) {
      unparsedAll.push(`${family.name} ${flag}`);
      diagnostics.push({ code: "unparsed-flag", message: `${flag} is named in the usage text of omega ${family.name} but was not attached to a command`, symbol: `${pkgId}/${family.name}/${family.name}` });
    }
    const report = reportFamilies.find((r) => r.family === family.name);
    if ((report?.signals ?? []).length > 0) diagnostics.push({ code: "help-fallback", message: `omega ${family.name} --help: ${report.signals.join("; ")}; the reference uses ${report.pageSource}`, symbol: `${pkgId}/${family.name}/${family.name}` });
    const helpText = (helpByFamily.get(family.name) || family.usage).trim();
    const listed = summaries.get(family.name) ?? names.map((n) => summaries.get(n)).find(Boolean);
    const completion = names.map((n) => completions.get(n)).find(Boolean);
    const command = `omega ${family.name}`;
    const authored = referenceDocsFor(referenceDocs, family.name);
    const stale = applyReferenceDocs({ path: command, flags: parsed.flags, arguments: parsed.arguments, subcommands: parsed.subcommands }, authored.data, authored.shared, authored.groups);
    for (const key of stale) diagnostics.push({ code: "stale-reference-doc", message: `scripts/docs/cli-reference-docs/${family.name}.json: ${key} matches nothing in ${command}`, symbol: `${pkgId}/${family.name}/${family.name}` });
    fillFlagNotes(parsed.flags, parsed.notes);
    if (completion) {
      fillFlagDocs(parsed.flags, completion.flags);
      fillSubcommandDocs(parsed.subcommands, completion.subcommands);
      for (const sub of allSubcommands(parsed.subcommands)) fillFlagDocs(sub.flags, completion.flags);
    }
    const doc = docFor({ parsed, family, ee, experimental, summaryFallback: listed, completionSummary: completion?.summary, envText: helpText, description: authored.data.description });
    modules.push({ id: `${pkgId}/${family.name}`, slug: family.name, importPath: `omega ${family.name}`, ...(doc?.summary ? { summary: doc.summary } : {}), symbolCount: 1 });
    const exitCodes = exitCodesFor(names, undefined);
    diagnostics.push(...exitDiagnostics(exitCodes, `${pkgId}/${family.name}/${family.name}`, command));
    symbols.push(commandSymbol({
      moduleId: `${pkgId}/${family.name}`, slug: family.name, display: command, command, aliases: [...family.aliases].sort(),
      parsed, helpText, doc, exitCodes, edition: ee.family ? "ee" : "oss", experimental: Boolean(experimental.family), category: family.group, pkgId,
      localEndpointsList: family.name === "web" ? web.endpoints : undefined
    }));
    if (!doc?.summary) diagnostics.push({ code: "undocumented", message: `omega ${family.name} has no description`, symbol: `${pkgId}/${family.name}/${family.name}` });
  }
  // The CLI's own codes come from the cases that run no family (unknown commands, --version, help). A case
  // of an internal family (one `help --all` leaves out) documents that family, not omega itself.
  const rootCodes = exitCodeRows(SECTIONS.flatMap((s) => s.cases).filter((c) => !c.bin && !families.some((f) => [f.name, f.dispatchName, ...f.aliases].includes(c.args[0]))), COMMAND_EXIT_CODES.omega);
  diagnostics.push(...exitDiagnostics(rootCodes, `${pkgId}/index/omega`, "omega"));
  const familySummary = new Map(symbols.map((sym) => [sym.cli.path, sym.doc?.summary]));
  const rootCli = {
    family: "omega", path: "omega", usage: ["omega <command> [options]"],
    subcommands: ordered.map((f) => ({
      path: `omega ${f.name}`, family: f.name, ...(f.aliases.length ? { aliases: [...f.aliases].sort() } : {}),
      ...(familySummary.get(`omega ${f.name}`) ? { doc: { summary: familySummary.get(`omega ${f.name}`) } } : {})
    })).sort((a, b) => cmp(a.path, b.path)),
    flags: [
      { name: "--help", aliases: ["-h"], doc: docOf("Print the short help. `omega help --all` prints every command and flag.") },
      { name: "--version", aliases: ["-v"], doc: docOf("Print the version of the CLI.") }
    ],
    arguments: [{ name: "command", optional: true, doc: docOf("The command to run. `omega <command> --help` prints its usage.") }],
    exitCodes: rootCodes, helpText: shortHelp
  };
  const rootDoc = { summary: "The terminal entry point to Omega Core.", markdown: "`omega` is the terminal entry point to Omega Core. `omega --help` prints the short help, `omega help --all` the complete reference, and `omega <command> --help` one command.\n\nExit codes are listed in the [exit-codes reference](" + EXIT_PAGE + ").", links: [{ text: "exit-codes reference", href: EXIT_PAGE }] };
  symbols.push({ id: `${pkgId}/index/omega`, name: "omega", slug: "omega", kind: "command", module: `${pkgId}/index`, importPaths: ["omega"], doc: rootDoc, cli: rootCli, edition: "oss", hashes: { signature: sha16(rootCli.subcommands.map((s) => s.path).join("\n")), doc: sha16(rootDoc.markdown) } });
  const bins = readBinaries(repoRoot);
  for (const bin of bins.filter((b) => b.excluded)) diagnostics.push({ code: "excluded-binary", message: `${bin.binary} (package ${bin.packageName}) is maintainer tooling and is not documented` });
  for (const p of web.problems) diagnostics.push({ ...p, symbol: `${pkgId}/web/web` });
  const pkg = JSON.parse((await import("node:fs")).readFileSync(path.join(repoRoot, "packages", "cli", "package.json"), "utf8"));
  const shard = {
    schemaVersion: 1, source: sourceBlock(repoRoot, commit),
    package: { id: pkgId, language: "cli", name: "omega", slug: "omega", project: "cli", group: "Agent framework", subgroup: "Tooling", version: pkg.version, edition: "oss",
      // No readme: the package README of @omega/cli is published with its TypeScript reference, and a
      // README that only reprints `omega --help` repeats what the command page already shows.
      registry: { kind: "npm", name: "@omega/cli" }, summary: "The omega command-line interface: setup, chat, run, evaluate, release and operate agents." },
    modules: modules.sort((a, b) => cmp(a.id, b.id)), symbols: symbols.sort((a, b) => cmp(a.id, b.id)),
    diagnostics: diagnostics.sort((a, b) => cmp(a.code, b.code) || cmp(a.symbol ?? "", b.symbol ?? "") || cmp(a.message, b.message))
  };
  return { shard, flagMentions, unparsed: unparsedAll, bins };
}

export async function buildBinaryShard({ repoRoot, commit, bin, scratchRoot }) {
  const run = await runCli(scratchRoot, `bin-${bin.binary}`, ["--help"], path.join(repoRoot, bin.entry));
  const helpText = (run.stdout.trim() || run.stderr.trim());
  const pkgId = `cli:${bin.binary}`;
  const family = { name: bin.binary, dispatchName: bin.binary, aliases: [], binary: bin.binary };
  const parsed = parseFamily(family, helpText);
  const authored = referenceDocsFor(readReferenceDocs(), bin.binary);
  const stale = applyReferenceDocs({ path: bin.binary, flags: parsed.flags, arguments: parsed.arguments, subcommands: parsed.subcommands }, authored.data, authored.shared, authored.groups);
  fillFlagNotes(parsed.flags, parsed.notes);
  const doc = docFor({ parsed, family: { name: bin.binary }, ee: { subcommands: {}, flags: {} }, experimental: { subcommands: {} }, summaryFallback: bin.description, envText: helpText, description: authored.data.description });
  const exitCodes = exitCodesFor([], bin.binary);
  const sym = commandSymbol({ moduleId: `${pkgId}/index`, slug: bin.binary, display: bin.binary, command: bin.binary, aliases: [], parsed, helpText, doc, exitCodes, edition: "oss", category: bin.packageName, pkgId });
  sym.id = `${pkgId}/index/${bin.binary}`;
  const diagnostics = [...exitDiagnostics(exitCodes, sym.id, bin.binary)];
  for (const key of stale) diagnostics.push({ code: "stale-reference-doc", message: `scripts/docs/cli-reference-docs/${bin.binary}.json: ${key} matches nothing in ${bin.binary}`, symbol: sym.id });
  if (run.status !== 0) diagnostics.push({ code: "help-exit", message: `${bin.binary} --help exited ${run.status ?? run.signal}` });
  for (const flag of parsed.unparsed) diagnostics.push({ code: "unparsed-flag", message: `${flag} is named in the usage text but was not attached to a command`, symbol: sym.id });
  return {
    shard: {
      schemaVersion: 1, source: sourceBlock(repoRoot, commit),
      package: { id: pkgId, language: "cli", name: bin.binary, slug: bin.binary, project: "cli", group: "Agent framework", subgroup: "Tooling", version: bin.version, edition: "oss",
        registry: { kind: "npm", name: bin.packageName }, summary: bin.description || `The ${bin.binary} command of ${bin.packageName}.` },
      modules: [{ id: `${pkgId}/index`, slug: "index", importPath: bin.binary, symbolCount: 1 }],
      symbols: [sym], diagnostics
    },
    flagMentions: parsed.flagMentions, unparsed: parsed.unparsed.map((f) => `${bin.binary} ${f}`)
  };
}

export async function extract({ repoRoot, packages, out, check = false, commit } = {}) {
  if (path.resolve(repoRoot) !== path.resolve(REPO_ROOT)) throw new Error("scripts/reference/cli must run from the repository it documents");
  const pin = gitCommit(repoRoot, commit);
  // A folder of its own: a second run on this machine must not empty it while help calls run.
  const scratchRoot = mkdtempSync(path.join(os.tmpdir(), "omega-reference-cli-"));
  try {
    const omega = await buildOmegaShard({ repoRoot, commit: pin, scratchRoot });
    const shards = [omega.shard];
    let flagMentions = omega.flagMentions;
    const unparsed = [...omega.unparsed];
    for (const bin of omega.bins.filter((b) => !b.excluded && b.binary !== "omega")) {
      const built = await buildBinaryShard({ repoRoot, commit: pin, bin, scratchRoot });
      shards.push(built.shard);
      flagMentions += built.flagMentions;
      unparsed.push(...built.unparsed);
    }
    const selected = packages?.length ? shards.filter((s) => packages.includes(s.package.slug)) : shards;
    const result = writeShards({ out, shards: selected, check });
    return { ...result, shards: selected, flagMentions, unparsed, coverage: Object.fromEntries(selected.map((s) => [s.package.slug, coverage(s)])) };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  if (!value("--out")) {
    process.stderr.write("usage: extract.mjs --out <dir> [--check]   (run `pnpm build` first)\n");
    process.exit(2);
  }
  const result = await extract({ repoRoot: path.resolve(HERE, "..", "..", ".."), out: path.resolve(value("--out")), check: args.includes("--check") });
  for (const s of result.shards) process.stdout.write(`cli:${s.package.slug}: ${s.symbols.length} commands, ${s.diagnostics.length} diagnostics\n`);
  process.stdout.write(`flag mentions ${result.flagMentions}, unattached ${result.unparsed.length}\n`);
  if (result.stale.length > 0) {
    for (const item of result.stale) process.stderr.write(`STALE ${item.file}: ${item.reason}\n`);
    process.exit(1);
  }
}
