// The files coding agents read: the skills under skills/, the Claude Code plugin manifests, the
// agent rules and the AGENTS.md template. Every code block in a skill is an include of a file CI
// runs, and shows exactly that file's lines; every link resolves; the manifests have the shapes
// Claude Code and the Agent Skills format require.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const SKILLS = join(REPO, "skills");
const TEMPLATE = "examples/docs/get-started/AGENTS.template.md";
const RULES = "docs/public-docs/_agents/rules.md";
const AGENT_FILES = [TEMPLATE, RULES];

const read = (path: string) => readFileSync(join(REPO, path), "utf8");

function markdownFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...markdownFiles(full));
    else if (entry.name.endsWith(".md")) out.push(relative(REPO, full).split("\\").join("/"));
  }
  return out.sort();
}

const skillDirs = readdirSync(SKILLS, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
const skillFiles = markdownFiles(SKILLS);

interface Fence {
  readonly line: number;
  readonly lang: string;
  readonly body: string[];
  readonly markers: string[];
}

/** Fenced blocks with the marker comments stacked directly above each one. */
function fences(text: string): Fence[] {
  const lines = text.split("\n");
  const out: Fence[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const open = /^(\s*)(`{3,}|~{3,})\s*([\w-]*)/.exec(lines[index]!);
    if (!open) continue;
    const markers: string[] = [];
    for (let above = index - 1; above >= 0 && /^\s*<!--\s*(include|verified-by|output-of):.*-->\s*$/.test(lines[above]!); above -= 1) {
      markers.unshift(lines[above]!.trim());
    }
    const body: string[] = [];
    let close = index + 1;
    while (close < lines.length && !lines[close]!.trim().startsWith(open[2]!)) body.push(lines[close++]!);
    out.push({ line: index + 1, lang: open[3] ?? "", body, markers });
    index = close;
  }
  return out;
}

/** Where a CI runner executes an included file: a cookbook recipe, or a docs snippet beside its test. */
function ciRunsIt(path: string): boolean {
  if (/^examples\/cookbook\/\d{2}-[a-z0-9-]+\//.test(path)) return true;
  if (/^examples\/docs\/(?!migrate\/[^/]+\/before\/)/.test(path) && path.endsWith(".ts")) {
    const tests = readdirSync(join(REPO, dirname(path))).filter((name) => name.endsWith(".test.ts"));
    const stem = path.slice(path.lastIndexOf("/") + 1, -3);
    return tests.some((name) => readFileSync(join(REPO, dirname(path), name), "utf8").includes(`./${stem}.ts`));
  }
  return false;
}

test("each skill has Agent Skills frontmatter whose name is its directory", () => {
  assert.deepEqual(skillDirs, [
    "omega-core",
    "omega-integration-author",
    "omega-migrate-from-genkit",
    "omega-migrate-from-langchain",
    "omega-migrate-from-langgraph",
    "omega-migrate-from-mastra",
    "omega-migrate-from-openai-agents",
    "omega-migrate-from-vercel-ai-sdk"
  ]);
  for (const dir of skillDirs) {
    const text = read(`skills/${dir}/SKILL.md`);
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(front, `${dir}: SKILL.md starts with YAML frontmatter`);
    const field = (key: string) => new RegExp(`^${key}: (.+)$`, "m").exec(front[1]!)?.[1]?.trim();
    const name = field("name");
    const description = field("description");
    assert.equal(name, dir, `${dir}: name matches the directory`);
    assert.match(name!, /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/, `${dir}: name is 1-64 lower-case letters, digits and single hyphens`);
    assert.ok(description && description.length >= 20 && description.length <= 1024, `${dir}: description is 20-1024 characters`);
    assert.ok(text.split("\n").length < 500, `${dir}: SKILL.md stays under 500 lines`);
  }
});

test("every code block in a skill is an include of a file CI runs, and shows exactly its lines", () => {
  let included = 0;
  for (const file of skillFiles) {
    for (const fence of fences(read(file))) {
      const includes = fence.markers.filter((marker) => marker.includes("include:"));
      const verified = fence.markers.filter((marker) => marker.includes("verified-by:"));
      assert.ok(includes.length === 1 || (includes.length === 0 && verified.length > 0), `${file}:${fence.line}: a \`${fence.lang}\` block needs an include or a verified-by marker`);
      for (const marker of verified) {
        const target = /verified-by:\s*(\S+)/.exec(marker)![1]!;
        assert.ok(existsSync(join(REPO, target)), `${file}:${fence.line}: verified-by names a missing file ${target}`);
      }
      if (includes.length === 0) {
        assert.ok(["bash", "sh", "text"].includes(fence.lang), `${file}:${fence.line}: only a shell or text block may go without an include`);
        continue;
      }
      const match = /include:\s*([^#\s]+)(?:#L(\d+)-L(\d+))?/.exec(includes[0]!)!;
      const path = match[1]!;
      assert.ok(existsSync(join(REPO, path)), `${file}:${fence.line}: include names a missing file ${path}`);
      assert.ok(ciRunsIt(path), `${file}:${fence.line}: ${path} is not a file CI runs (a cookbook recipe, or an examples/docs snippet imported by a test beside it)`);
      const lines = read(path).replace(/\n$/, "").split("\n");
      const expected = match[2] ? lines.slice(Number(match[2]) - 1, Number(match[3])) : lines;
      assert.deepEqual(fence.body, expected, `${file}:${fence.line}: the block differs from ${path}${match[2] ? `#L${match[2]}-L${match[3]}` : ""}; run node scripts/check-public-docs.mjs --fix --only include --paths ${file}`);
      included += 1;
    }
  }
  assert.ok(included >= 10, `expected the skills to include tested files, found ${included}`);
});

test("the LangChain skill maps middleware and the call-limit middleware to the runtime options that exist", () => {
  const options = /export interface RuntimeMiddlewareOptions \{([\s\S]*?)\n\}/.exec(read("packages/core/src/runtime-middleware.ts"))?.[1] ?? "";
  for (const name of ["middleware", "maxModelCalls", "toolCallLimits"]) {
    assert.match(options, new RegExp(`readonly ${name}\\?:`), `RuntimeMiddlewareOptions declares ${name}`);
  }
  const page = read("docs/public-docs/components/middleware-and-wrappers.md");
  assert.match(page, /^## Run middleware$/m);
  const limitsPage = read("docs/public-docs/components/middleware-and-wrappers-limits.md");
  assert.match(limitsPage, /^## Limit model and tool calls$/m);

  const skill = read("skills/omega-migrate-from-langchain/SKILL.md");
  assert.doesNotMatch(skill, /no middleware API|has no middleware/i, "the skill must not say Omega has no middleware");
  const rows = skill.split("\n").filter((line) => line.startsWith("| "));
  // The Omega side of the row: its mapping and its link, not the LangChain names.
  const row = (langchain: RegExp) => rows.find((line) => langchain.test(line.split("|")[1] ?? ""))?.split("|").slice(2).join("|") ?? "";
  const expected: Array<[RegExp, string[]]> = [
    [/`middleware: \[/, ["`middleware`", "`beforeModel`", "`afterModel`", "`beforeTool`", "`afterTool`", "middleware-and-wrappers.md#run-middleware"]],
    [/modelCallLimitMiddleware.*toolCallLimitMiddleware/, ["`maxModelCalls`", "`toolCallLimits`", '`"*"`', "`OmegaRunLimitExceededError`", "middleware-and-wrappers.md#limit-model-and-tool-calls"]]
  ];
  for (const [langchain, names] of expected) {
    const found = row(langchain);
    assert.ok(found, `the concept map has a row for ${langchain}`);
    for (const name of names) assert.ok(found.includes(name), `the ${langchain} row names ${name}`);
  }
});

test("the migration skills and the core skill list as missing only what the code still lacks", () => {
  // Each feature the skills once listed as missing, read from the code or the generated CLI reference.
  const runtime = read("packages/core/src/runtime.ts");
  for (const stage of ["input", "output"]) {
    assert.match(runtime, new RegExp(`runGuardrailStage\\(\\{[^}]*stage: "${stage}"`), `the runtime runs ${stage} guardrail checks`);
  }
  assert.match(runtime, /responseFormatRequestField\(agent\)/, "the runtime sends the agent's output schema as the request's format");
  assert.match(read("packages/core/src/structured-output-repair.ts"), /OMEGA_DEFAULT_STRUCTURED_OUTPUT_REPAIRS = 1;/, "runJson asks for one repair by default");
  // Since 725162d29 the public CLI reference abbreviates a usage line over 160 characters to `[options]`; the
  // complete line is the command's own help, read here from its source.
  assert.match(read("packages/cli/src/web-command.ts"), /"omega web [^"\n]*\[--spec <file>\]/, "omega web serves an agent spec");
  assert.match(read("packages/cli/src/cli-main.ts"), /omega workflow resume <runId> [^\n]*\[--value text\|--value-json json\]/, "omega workflow resume answers a wait");

  const stale: Array<[RegExp, string]> = [
    [/stored on the spec and not enforced/i, "a guardrail with a check is enforced"],
    [/does not use a vendor's JSON-schema mode/i, "runJson sends the schema natively on openai: and anthropic:"],
    [/does not ask the model to repair/i, "runJson asks for one repair by default"],
    [/takes no spec/i, "omega web --spec serves your agent"],
    [/resumed from the SDK only/i, "omega workflow resume --value answers a wait"],
    [/stored and not enforced/i, "a guardrail with a check is enforced"]
  ];
  const migrateSkills = skillFiles.filter((file) => /^skills\/omega-migrate-[^/]+\/SKILL\.md$/.test(file));
  assert.ok(migrateSkills.length >= 6, `expected the six migration skills, found ${migrateSkills.length}`);
  // The core skill too: the Claude Code plugin loads it for every Omega task.
  for (const file of [...migrateSkills, "skills/omega-core/SKILL.md"]) {
    const text = read(file);
    for (const [claim, why] of stale) assert.doesNotMatch(text, claim, `${file} says ${claim}, but ${why}`);
  }
});

test("every relative link in the skills and the agent files resolves", () => {
  for (const file of [...skillFiles, ...AGENT_FILES]) {
    const text = read(file).replace(/```[\s\S]*?```/g, "").replace(/<!--[\s\S]*?-->/g, "");
    for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target!) || target!.startsWith("#")) continue;
      const path = resolve(REPO, dirname(file), target!.replace(/#.*$/, ""));
      assert.ok(existsSync(path), `${file}: link ${target} resolves to nothing`);
    }
  }
});

test("the Claude Code plugin is the repository root, and its marketplace lists it", () => {
  const plugin = JSON.parse(read(".claude-plugin/plugin.json"));
  const marketplace = JSON.parse(read(".claude-plugin/marketplace.json"));
  assert.match(plugin.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "plugin name is kebab-case");
  for (const key of ["version", "description"]) assert.equal(typeof plugin[key], "string", `plugin.json has ${key}`);
  assert.equal(typeof plugin.author?.name, "string", "plugin.json has author.name");
  assert.equal(typeof marketplace.name, "string");
  assert.equal(typeof marketplace.owner?.name, "string", "marketplace.json has owner.name");
  assert.deepEqual(marketplace.plugins.map((entry: { name: string; source: string }) => [entry.name, entry.source]), [[plugin.name, "./"]]);
  assert.ok(statSync(join(REPO, "skills")).isDirectory(), "the plugin's skills are in skills/ at its root");
});

test("the AGENTS.md template and the agent rules point at files that exist", () => {
  const template = read(TEMPLATE);
  assert.match(template, /skills\/omega-core\/SKILL\.md/);
  assert.ok(existsSync(join(REPO, "skills/omega-core/SKILL.md")));
  assert.match(template, /docs\/public-docs\/site\/build\.mjs/);
  assert.ok(existsSync(join(REPO, "docs/public-docs/site/build.mjs")));
  const rules = read(RULES).split("\n").filter((line) => line.startsWith("- "));
  assert.ok(rules.length >= 8, "the rules file holds the rules as list items");
  for (const rule of rules) {
    const links = [...rule.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1]!);
    const pages = links.map((link) => relative(REPO, resolve(REPO, dirname(RULES), link.replace(/#.*$/, ""))).split("\\").join("/"));
    const isPage = (path: string) => /^docs\/public-docs\/(?!_)[\w/-]+\.md$/.test(path) || /^examples\/cookbook\/\d{2}-[a-z0-9-]+\/README\.md$/.test(path);
    assert.ok(pages.some(isPage), `rule links a docs page: ${rule.slice(0, 60)}`);
    assert.ok(links.some((link) => link.includes("examples/")), `rule links a tested file: ${rule.slice(0, 60)}`);
  }
});

test("the MCP client configurations the coding-agents page shows start the local docs server", () => {
  const server = "scripts/docs/mcp/server.mjs";
  assert.ok(existsSync(join(REPO, server)), `${server} exists`);
  const configs = [
    "examples/docs/get-started/mcp/claude-code.sh",
    "examples/docs/get-started/mcp/codex.toml",
    "examples/docs/get-started/mcp/cursor.json",
    "examples/docs/get-started/mcp/vscode.json",
    "examples/docs/get-started/mcp/windsurf.json",
    "examples/docs/get-started/mcp/zed.json",
    "examples/docs/get-started/mcp/gemini-cli.json"
  ];
  const page = read("docs/public-docs/get-started/coding-agents.md");
  for (const config of configs) {
    const text = read(config);
    assert.ok(page.includes(`<!-- include: ${config} -->`), `the page shows ${config}`);
    assert.ok(text.includes("omega-docs"), `${config} names the server omega-docs`);
    assert.ok(text.includes(`/${server}`), `${config} starts ${server}`);
    if (config.endsWith(".json")) {
      const parsed = JSON.parse(text);
      const servers = parsed.mcpServers ?? parsed.servers ?? parsed.context_servers;
      assert.equal(servers?.["omega-docs"]?.command, "node", `${config}: omega-docs runs node`);
      assert.ok(servers["omega-docs"].args.some((arg: string) => arg.endsWith(`/${server}`)), `${config}: its first argument is the server`);
    }
  }
});
