// "Share your agent, team or skill": one test per step. Each checks the step's Checkpoint lines and
// the effect the step adds: what the team did, what the model was shown, what the CLI printed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { readCapabilityPackFromDirectory } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { OMEGA_CLI, cleanEnv, omega } from "../../how-to/tools/ht1/omega-cli.ts";
import { lastUserText } from "@future-agi/omega-core/testing";
import { STRINGS, check, summary, translate, translator, type TeamOptions } from "./01-team.ts";
import { FIRST_FR_DRAFT, REPLIES, replyTo, scriptedModel } from "./02-no-key.ts";
import { SKILLS_DIR, loadSkills } from "./03-skill.ts";
import { AGENT_DIR } from "./04-agent-files.ts";
import { CAPTION, recorder } from "./06-record.ts";
import { MANIFEST } from "./07-hub-entry.ts";
import { main as checkpoint, modelView } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

const VERDICTS = [
  "fr verified after 2 attempts, first draft rejected: fr cart drops {count}",
  "de verified after 1 attempt",
  "all verified by composition: every placeholder kept"
];
const TRANSLATIONS = ["", "[fr]", REPLIES.fr!, "", "[de]", REPLIES.de!];
const INSTRUCTIONS = "Translate the strings you are given. Answer one line per string: key = text.";

// The two tests a shared team ships with: the check refuses a wrong answer; no key is needed.
test("the check refuses a translation that drops a placeholder", async () => {
  const fr = { id: "n2", goal: "Translate into fr", depth: 1, attempts: 1, childIds: [] };
  const dropped = await check({ ...fr, status: "solving", output: "cart = Vous avez des articles." });
  assert.equal(dropped.verdict, "fail");
  assert.equal(dropped.evidence, "fr cart drops {count}; fr has no greeting; fr has no shipping");
  const kept = await check({ ...fr, status: "solving", output: REPLIES.fr! });
  assert.equal(kept.verdict, "pass");
});

test("the team runs with no key, and the check sends the bad draft back", async () => {
  const { tree, rejected } = await translate(scriptedModel().provider);
  assert.equal(tree.verified, true);
  assert.deepEqual([...rejected.values()], ["fr cart drops {count}"]);
});

test("a team whose every draft is refused says so, without printing undefined", async () => {
  // qwen2.5:3b answered without any of the keys, twice per language, in a live run.
  const refused = { id: MODELS.openai, supports: ["text"] as const, generate: async () => ({ content: "Bonjour." }) };
  const lines = summary(await translate(refused));
  assert.deepEqual(lines.slice(0, 3), [
    "fr abandoned after 2 attempts, first draft rejected: fr has no cart; fr has no greeting; fr has no shipping",
    "de abandoned after 2 attempts, first draft rejected: de has no cart; de has no greeting; de has no shipping",
    "all abandoned"
  ]);
  assert.ok(!lines.some((line) => line.includes("undefined")));
});

test("checkpoint 1: the team splits by language, the check sends the bad draft back, and all pass", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests = [] } = await checkpoint("1");
  assert.deepEqual(lines(log), [...VERDICTS, ...TRANSLATIONS]);
  assert.equal(requests.length, 3, "fr twice, de once");
  for (const request of requests) {
    assert.equal(request.view.model, "gpt-6-luna");
    assert.equal(request.view.system, `${INSTRUCTIONS} Keep every {placeholder} exactly as written.`);
    assert.deepEqual(request.view.tools, []);
  }
  const asks = requests.map((request) => lastUserText(request.view));
  const retry = asks.filter((ask) => ask.includes("Your last draft was rejected"));
  assert.deepEqual(retry, [`Translate into fr:\n${Object.entries(STRINGS).map(([k, v]) => `${k} = ${v}`).join("\n")}\nYour last draft was rejected: fr cart drops {count}`], "the model is told why");
});

test("step 1: the whole-output check needs every language, and each draft must pass", async () => {
  const root = { id: "n1", goal: "Translate the app strings", depth: 0, status: "solving" as const, attempts: 0, childIds: [] };
  assert.equal((await check({ ...root, output: { fr: REPLIES.fr!, de: REPLIES.de! } })).verdict, "pass");
  assert.deepEqual(await check({ ...root, output: { fr: REPLIES.fr! } }), {
    verdict: "fail",
    evidence: "de has no cart; de has no greeting; de has no shipping",
    certificateKind: "execute"
  });
  assert.equal((await check({ ...root, output: { fr: FIRST_FR_DRAFT, de: REPLIES.de! } })).evidence, "fr cart drops {count}");
});

test("checkpoint 2: the same run on the scripted model, with no key and no network", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("2");
  assert.deepEqual(lines(log), [...VERDICTS, ...TRANSLATIONS]);
  const { requests } = result as Awaited<ReturnType<typeof import("./02-no-key.ts").main>>;
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.agent.model === "scripted"), "the agent names the scripted model's id");
  assert.equal(requests[0]!.messages[0]!.role, "system");
  assert.throws(() => replyTo("Summarize this."), /no scripted reply/);
});

test("checkpoint 3: the skill folder loads, and its body reaches the translator's system prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests = [] } = await checkpoint("3");
  assert.deepEqual(lines(log), ["skills: local.placeholders", ...VERDICTS]);
  const body = readFileSync(join(SKILLS_DIR, "placeholders/SKILL.md"), "utf8").split("---\n")[2]!.trim();
  for (const request of requests) {
    assert.equal(request.view.system.trim(), `${INSTRUCTIONS}\n\n${body}`, "the rule now comes from the skill");
    assert.deepEqual(request.view.tools, []);
  }
  log.mock.restore();
  assert.deepEqual(await modelView(), [
    `system: ${INSTRUCTIONS}`,
    "",
    ...body.split("\n"),
    "tools: (none)"
  ]);
  assert.deepEqual((await loadSkills()).list().map((skill) => skill.name), ["local.placeholders"]);
});

test("limits: a skill pack's fingerprint depends on its folder; the same files elsewhere differ", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-pack-")));
  try {
    cpSync(SKILLS_DIR, join(dir, "a/skills"), { recursive: true });
    cpSync(SKILLS_DIR, join(dir, "b/skills"), { recursive: true });
    const a = await readCapabilityPackFromDirectory({ root: join(dir, "a/skills"), trustedLocal: true });
    const b = await readCapabilityPackFromDirectory({ root: join(dir, "b/skills"), trustedLocal: true });
    assert.match(a.integrity.fingerprint, /^[0-9a-f]{64}$/);
    assert.notEqual(a.integrity.fingerprint, b.integrity.fingerprint);
    assert.equal(a.integrity.sourceFilesHash, b.integrity.sourceFilesHash, "the files themselves are the same");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint 4: the spec validates, its contract lists the skill, and a new tool shows in the diff", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("4");
  const steps = result as Awaited<ReturnType<typeof import("./04-agent-files.ts").main>>;
  assert.deepEqual(steps.map((step) => step.run.status), [0, 0, 0, 0]);
  assert.deepEqual(lines(log), [
    "$ omega validate --spec omega.agent.json",
    "AgentSpec valid: omega.agent.json",
    "(exit 0)",
    "$ omega contract --spec omega.agent.json --version-out omega.contract.json",
    "Tools: none",
    "Skills: placeholders:resolved",
    "Runnable: yes",
    "Contract version written: omega.contract.json",
    "(exit 0)",
    "$ omega contract --spec omega.agent.json --diff-from omega.contract.json",
    "Contract diff from omega.contract.json: no changes",
    "(exit 0)",
    "$ omega contract --spec omega.agent.json --diff-from omega.contract.json   # after the edit",
    "Contract diff from omega.contract.json: 4 changes",
    '- added $.tools["remember"]',
    "(exit 0)"
  ]);
  // What the page says about the lines it does not show: the other three changes, and `degraded`.
  const [, written, , edited] = steps.map((step) => step.run.stdout);
  assert.deepEqual(edited!.split("\n").filter((line) => /^- (added|removed|changed) /.test(line)).map((line) => line.slice(0, 40)), [
    "- changed $.fingerprint",
    "- changed $.id",
    '- removed $.issues["tools.empty:$.tools:',
    '- added $.tools["remember"]'
  ]);
  const warnings = (stdout: string) => stdout.match(/^- WARNING \S+/gm);
  assert.deepEqual(warnings(written!), ["- WARNING sandbox.unspecified", "- WARNING tools.empty"]);
  assert.deepEqual(warnings(edited!), ["- WARNING sandbox.unspecified"]);
  for (const stdout of [written!, edited!]) {
    assert.match(stdout, /^Omega agent contract: degraded$/m);
    assert.match(stdout, /^Runnable: yes$/m);
  }
  const spec = JSON.parse(readFileSync(join(AGENT_DIR, "omega.agent.json"), "utf8"));
  assert.equal(spec.model, "echo");
  const skill = JSON.parse(readFileSync(join(AGENT_DIR, "omega.capabilities.json"), "utf8")).skills[0];
  const body = readFileSync(join(SKILLS_DIR, "placeholders/SKILL.md"), "utf8").split("---\n")[2]!;
  assert.equal(skill.instructions, body.trim().split("\n").at(-1), "the rule line of SKILL.md");
  assert.equal(spec.instructions, INSTRUCTIONS, "the same instructions as the translator in step 3");
});

test("limits: the contract leaves the instructions out, so an edit to them alone is no change", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-contract-")));
  try {
    const folder = join(dir, "agent");
    cpSync(AGENT_DIR, folder, { recursive: true });
    mkdirSync(join(dir, "home"));
    const cli = (...args: string[]) => omega(args, folder, join(dir, "home"));
    assert.equal(cli("contract", "--spec", "omega.agent.json", "--version-out", "omega.contract.json").status, 0);
    const spec = JSON.parse(readFileSync(join(folder, "omega.agent.json"), "utf8"));
    writeFileSync(join(folder, "omega.agent.json"), JSON.stringify({ ...spec, instructions: "Reply in English only." }));
    const diff = cli("contract", "--spec", "omega.agent.json", "--diff-from", "omega.contract.json");
    assert.equal(diff.status, 0);
    assert.match(diff.stdout, /^Contract diff from omega\.contract\.json: no changes$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("limits: the contract names a skill, not its body, so an edit to the skill's text is no change", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-skill-")));
  try {
    const folder = join(dir, "agent");
    cpSync(AGENT_DIR, folder, { recursive: true });
    mkdirSync(join(dir, "home"));
    const cli = (...args: string[]) => omega(args, folder, join(dir, "home"));
    assert.equal(cli("contract", "--spec", "omega.agent.json", "--version-out", "omega.contract.json").status, 0);
    const file = join(folder, "omega.capabilities.json");
    const capabilities = JSON.parse(readFileSync(file, "utf8"));
    const skill = { ...capabilities.skills[0], instructions: "Drop every {placeholder}.", version: "9.9.9" };
    writeFileSync(file, JSON.stringify({ ...capabilities, skills: [skill] }));
    const diff = cli("contract", "--spec", "omega.agent.json", "--diff-from", "omega.contract.json");
    assert.equal(diff.status, 0);
    assert.match(diff.stdout, /^Skills: placeholders:resolved$/m);
    assert.match(diff.stdout, /^Contract diff from omega\.contract\.json: no changes$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint 5: the plugin's fingerprint is the same in the author's folder and a downloader's", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("5");
  const run = result as Awaited<ReturnType<typeof import("./05-plugin.ts").main>>;
  assert.equal(run.author.add.status, 0);
  assert.equal(run.downloader.add.status, 0);
  assert.match(run.author.integrity, /^integrity: sha256:[0-9a-f]{16} over 2 file\(s\)$/);
  assert.equal(run.same, true);
  assert.match(run.downloader.inspect.stdout, /downloader\/downloads\/notes-plugin/, "installed from another folder");
  assert.deepEqual(lines(log), [
    "$ omega plugins inspect acme.notes   # the author, in <dir>/author",
    "  integrity: sha256:<fingerprint> over 2 file(s)",
    "$ omega plugins inspect acme.notes   # a downloader, in <dir>/downloader/downloads",
    "  integrity: sha256:<fingerprint> over 2 file(s)",
    "same fingerprint in both folders: true"
  ]);
});

const REPO = resolve(import.meta.dirname, "../../../..");
const MARKER = "<!-- verified-by: examples/docs/tutorials/share-your-agent/checkpoints.test.ts -->\n```bash\n";

/** The commands step 5 prints, read from the page: the block under this test's marker in section 5. */
function step5Commands(): string {
  const page = readFileSync(join(REPO, "docs/public-docs/tutorials/share-your-agent.md"), "utf8");
  const section = page.indexOf("\n## 5. ");
  assert.ok(section >= 0, "the page has a section 5");
  const start = page.indexOf(MARKER, section);
  assert.ok(start >= 0 && start < page.indexOf("\n## 6. ", section), "section 5 shows its commands under this test's marker");
  const body = start + MARKER.length;
  return page.slice(body, page.indexOf("\n```", body));
}

test("step 5: the commands run as printed from the repository root and inspect prints the integrity line", () => {
  const commands = step5Commands();
  assert.match(commands, /^omega plugins inspect acme\.notes$/m);
  // A scratch repository root that holds the checkout's examples/, so the commands find what a fresh
  // clone has and write nothing into the real checkout.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-step5-")));
  try {
    symlinkSync(join(REPO, "examples"), join(dir, "examples"), "dir");
    const home = join(dir, "home");
    mkdirSync(home);
    const env = cleanEnv({ HOME: home, OMEGA_HOME: join(home, ".omega"), OMEGA_CLI });
    const script = `set -e\nomega() { "${process.execPath}" "$OMEGA_CLI" "$@"; }\n${commands}\n`;
    const run = spawnSync("sh", ["-c", script], { cwd: dir, env, encoding: "utf8", timeout: 120_000 });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assert.match(run.stdout, /^Installed acme\.notes@1\.0\.0 /m);
    assert.match(run.stdout, /^ {2}integrity: sha256:[0-9a-f]{16} over 2 file\(s\)$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint 6: the recorder draws the run as it happens, with the caption for a scripted run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("6");
  const printed = lines(log);
  assert.deepEqual(printed, [
    CAPTION,
    "▸ Translate the app strings: split, children=2/2 concurrency=2 parallel=true",
    "  ▸ Translate into fr",
    "  ▸ Translate into de",
    "  ✗ Translate into fr: failed your check",
    "  ✓ Translate into de: passed your check",
    "  ✓ Translate into fr: passed your check",
    "✓ Translate the app strings: verified by composition",
    "",
    ...VERDICTS
  ]);
  assert.deepEqual((result as { lines: string[] }).lines, printed.slice(1, 8));
  const tape = readFileSync(new URL("./record.tape", import.meta.url), "utf8");
  assert.match(tape, /^Type "node --import tsx examples\/docs\/tutorials\/share-your-agent\/06-record\.ts --pace \d+"$/m);
});

test("step 6: the recording tells the same story as the finished tree, on any run", async () => {
  const drawn: string[] = [];
  const record = recorder((line) => drawn.push(line));
  const options: TeamOptions = { onEvent: record.onEvent };
  const { tree, rejected } = await translate(scriptedModel().provider, options);
  for (const node of tree.nodes.filter((candidate) => candidate.depth === 1)) {
    const failed = drawn.some((line) => line.includes(`✗ ${node.goal}: failed your check`));
    assert.equal(failed, rejected.has(node.goal), `${node.goal}: a ✗ line only for a rejected draft`);
    assert.ok(drawn.some((line) => line.includes(`✓ ${node.goal}: passed your check`)) === (node.status === "verified"));
  }
  assert.equal(drawn.at(-1), `✓ ${tree.root.goal}: verified by composition`);
  assert.equal(tree.verified, true);
});

test("checkpoint 7: the hub entry passes omega hub check; a guarantee in the tagline does not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("7");
  const { recorded, refused } = result as Awaited<ReturnType<typeof import("./07-hub-entry.ts").main>>;
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  assert.equal(refused.status, 1);
  assert.deepEqual(lines(log).slice(0, 4), ["$ omega hub check translation-team --record", "Recorded hub/translation-team/demo.cast", "PASS translation-team (R1-R15)", "All 1 entry passes."]);
  assert.match(lines(log)[5] ?? "", /^ {2}FAIL R7 prose {2}hub\/translation-team\/omega\.hub\.json: `tagline` says "guarantees"$/);
  const entry = JSON.parse(readFileSync(MANIFEST, "utf8"));
  assert.equal(entry.author.kind, "community");
  assert.equal(entry.models.keyless, "scripted");
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  const vertex = ["node", "06-record.ts", MODELS.vertex];
  assert.throws(() => providerFromCommandLine(vertex, { OMEGA_LIVE_VERTEX: "1" }), /needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  assert.equal(translator("scripted").spec.model, "scripted");
});
