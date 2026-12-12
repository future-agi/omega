// Keyless test for cookbook 10. Run: node --test examples/cookbook/10-prompt-versioned-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FilePromptRegistry, applyPromptVersionToAgentSpec, diffPromptVersions, renderPromptVersion } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { MESSAGE_PROMPT_ID, PROMPT_ID, createModel, publishInstructions, publishMessageTemplate, triage, triageAgent } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const V1_TEMPLATE = "You triage support tickets. Say which team should handle the ticket and why, in one sentence.";
const V2_TEMPLATE = "You triage support tickets. Reply with exactly one word: billing, bug or other.";
const TICKET = "I was charged twice this month.";
const RECIPE = fileURLToPath(new URL("./index.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
const systemOf = (request) => request.messages.find((message) => message.role === "system").content;
const userOf = (request) => request.messages.findLast((message) => message.role === "user").content;

/** `omega <args>` from the built CLI, in a scratch HOME and cwd, with no model credentials in reach. */
function omega(args, cwd) {
  const env = { ...process.env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1" };
  for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_VERTEX_CREDS", "OMEGA_VERTEX_SA", "GOOGLE_APPLICATION_CREDENTIALS"]) delete env[name];
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8" });
}

async function setUp() {
  const dir = tempDir("cookbook-10-");
  const store = join(dir, "prompts.json");
  const registry = new FilePromptRegistry(store);
  const model = createModel();
  const { v1, v2 } = await publishInstructions(registry, triageAgent(model).spec);
  const message = await publishMessageTemplate(registry);
  return { dir, store, registry, model, v1, v2, message };
}

test("version 1 is the shipped instructions, version 2 changes only the template", async () => {
  const { v1, v2, model } = await setUp();
  assert.equal(v1.promptId, PROMPT_ID);
  assert.equal(v1.version, 1);
  assert.equal(v1.template, V1_TEMPLATE);
  assert.equal(v1.role, "system");
  assert.equal(v1.model, model.id, "capturing a spec records its model");
  assert.deepEqual(v1.tags, ["agent-instructions", "release"]);
  assert.equal(v1.metadata.agentId, "support-triage");
  assert.match(v1.id, /^promptv_[0-9a-f]{16}$/);

  assert.equal(v2.version, 2);
  assert.equal(v2.previousVersionId, v1.id);
  assert.notEqual(v2.fingerprint, v1.fingerprint);
  assert.deepEqual(diffPromptVersions(v1, v2).changes, [{ path: "$.template", status: "changed", before: V1_TEMPLATE, after: V2_TEMPLATE }]);
});

test("the latest version is what the model is shown; rolling back by id shows version 1 again", async () => {
  const { registry, model, v1, v2 } = await setUp();

  const latest = await triage({ model, registry, ticket: TICKET });
  assert.equal(latest.version, 2);
  assert.equal(latest.versionId, v2.id);
  assert.equal(systemOf(model.requests[0]), V2_TEMPLATE);
  assert.equal(userOf(model.requests[0]), `Ticket from a free customer:\n${TICKET}`);
  assert.equal(latest.answer, "billing");

  const rolledBack = await triage({ model, registry, ticket: TICKET, versionId: v1.id });
  assert.equal(rolledBack.version, 1);
  assert.equal(systemOf(model.requests[1]), V1_TEMPLATE);
  assert.equal(rolledBack.answer, "Billing should take this one: the customer was charged twice.");
  assert.equal(model.calls, 2);
});

test("the message template fills defaults, takes overrides and refuses a missing required variable", async () => {
  const { message, registry, model } = await setUp();
  assert.deepEqual(message.variables, [
    { name: "plan", type: "string", required: false, defaultValue: "free" },
    { name: "ticket", type: "string", required: true }
  ]);
  const rendered = renderPromptVersion(message, { ticket: TICKET });
  assert.equal(rendered.rendered, `Ticket from a free customer:\n${TICKET}`);
  assert.deepEqual(rendered.defaultedVariables, ["plan"]);

  const pro = await triage({ model, registry, ticket: TICKET, plan: "pro" });
  assert.equal(pro.message.rendered, `Ticket from a pro customer:\n${TICKET}`);

  await assert.rejects(triage({ model, registry }), /^Error: Missing required prompt variables: ticket$/);
  assert.equal(model.calls, 1, "the failed render never reached the model");
});

test("a new version does not inherit the previous version's variables or defaults", async () => {
  const { registry } = await setUp();
  const next = await registry.createVersion({ promptId: MESSAGE_PROMPT_ID, name: "Ticket message", role: "user", template: "Ticket ({{plan}} plan):\n{{ticket}}" });
  assert.equal(next.version, 2);
  assert.throws(() => renderPromptVersion(next, { ticket: TICKET }), /Missing required prompt variables: plan/);
});

test("applying a captured version also switches the agent to the model it was captured with", async () => {
  const { v1, v2 } = await setUp();
  const spec = { id: "support-triage", name: "Support triage", instructions: "x", model: "some-other-model" };
  assert.equal(applyPromptVersionToAgentSpec(spec, v1).model, "scripted-triage");
  assert.deepEqual(applyPromptVersionToAgentSpec(spec, v1).metadata, { promptVersionId: v1.id, promptId: PROMPT_ID, promptFingerprint: v1.fingerprint });
  assert.equal(applyPromptVersionToAgentSpec(spec, v2).model, "scripted-triage");
});

test("the store is one JSON file that a fresh registry reloads", async () => {
  const { store, v1, v2, message } = await setUp();
  const file = JSON.parse(readFileSync(store, "utf8"));
  assert.equal(file.version, 1);
  assert.deepEqual(file.versions.map((version) => version.id).sort(), [v1.id, v2.id, message.id].sort());
  const reloaded = new FilePromptRegistry(store);
  assert.equal((await reloaded.latestVersion(PROMPT_ID)).id, v2.id);
  assert.equal((await reloaded.getVersion(v1.id)).template, V1_TEMPLATE);
});

test("omega prompt reads the same store: list, diff, get and render", async () => {
  const { dir, store, v1, v2, message } = await setUp();
  // The same ids the README's `prompt diff` command uses.
  assert.deepEqual([v1.id, v2.id], ["promptv_eac7f5920498d5a2", "promptv_c8cb0752d7dcc723"]);

  const list = omega(["prompt", "list", "--store", store], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.equal(
    list.stdout,
    `${v1.id} v1 support-triage Support triage instructions\n${v2.id} v2 support-triage Support triage instructions\n${message.id} v1 ticket-message Ticket message\n`
  );

  const diff = omega(["prompt", "diff", "--from", v1.id, "--to", v2.id, "--store", store], dir);
  assert.equal(diff.status, 0, diff.stderr);
  assert.equal(diff.stdout, "prompt diff changed (1 changes)\nchanged $.template\n");

  const get = omega(["prompt", "get", "latest", "--prompt-id", PROMPT_ID, "--store", store], dir);
  assert.equal(get.stdout, `${v2.id} v2 support-triage\n${V2_TEMPLATE}\n`);

  const render = omega(["prompt", "render", "latest", "--prompt-id", MESSAGE_PROMPT_ID, "--var", "ticket=Where is my invoice?", "--store", store], dir);
  assert.equal(render.status, 0, render.stderr);
  assert.equal(render.stdout, "Ticket from a free customer:\nWhere is my invoice?\n");

  const missing = omega(["prompt", "render", "latest", "--prompt-id", MESSAGE_PROMPT_ID, "--store", store], dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing required prompt variables: ticket/);

  // `omega prompt --help` shows --store on every subcommand that reads or writes the store.
  const help = omega(["prompt", "--help"], dir);
  assert.equal(help.status, 0, help.stderr);
  const helpLines = help.stdout.split("\n");
  for (const subcommand of ["from-spec", "version", "list", "get", "render", "diff"]) {
    const start = helpLines.findIndex((text) => text.trimStart().startsWith(`omega prompt ${subcommand} `));
    assert.notEqual(start, -1, `prompt ${subcommand} usage is listed`);
    let block = helpLines[start];
    for (let i = start + 1; i < helpLines.length && helpLines[i].startsWith("      "); i += 1) {
      block += ` ${helpLines[i].trim()}`;
    }
    assert.ok(block.includes("[--store .omega/prompts.json]"), `prompt ${subcommand} usage lists --store`);
  }
});

test("a version published with omega prompt version is the one the agent runs next, through the registry it already had", async () => {
  const { dir, store, registry, model } = await setUp();
  const v3Template = "You triage support tickets. Reply with exactly one word: billing, bug, account or other.";
  const published = omega(
    ["prompt", "version", "--prompt-id", PROMPT_ID, "--name", "Support triage instructions", "--template", v3Template, "--store", store],
    dir
  );
  assert.equal(published.status, 0, published.stderr);
  assert.match(published.stdout, /^prompt promptv_[0-9a-f]{16} v3 stored \(support-triage\)\n$/);

  // `registry` read the file before the CLI wrote to it; every read goes back to the file, so it sees v3.
  const run = await triage({ model, registry, ticket: TICKET });
  assert.equal(run.version, 3);
  assert.equal(systemOf(model.requests[0]), v3Template);
  assert.equal(run.answer, "billing");
});

test("two writers on one file keep each other's versions: the older registry numbers after the CLI's version", async () => {
  const { dir, store, registry, v1, v2, message } = await setUp();
  const cli = omega(["prompt", "version", "--prompt-id", PROMPT_ID, "--name", "Support triage instructions", "--template", "From the CLI.", "--store", store], dir);
  assert.equal(cli.status, 0, cli.stderr);
  const v3 = await registry.latestVersion(PROMPT_ID);
  assert.deepEqual([v3.version, v3.template], [3, "From the CLI."]);

  // A write re-reads the file under a lock first, so it neither erases v3 nor claims its number.
  const v4 = await registry.createVersion({ promptId: PROMPT_ID, name: "Support triage instructions", template: "From the SDK." });
  assert.deepEqual([v4.version, v4.previousVersionId], [4, v3.id]);
  const onDisk = JSON.parse(readFileSync(store, "utf8")).versions.map((version) => version.id).sort();
  assert.deepEqual(onDisk, [v1.id, v2.id, v3.id, v4.id, message.id].sort());
});

test("without --prompt-id, omega prompt version files the version under prompt_<slug of --name>", async () => {
  const { dir, store } = await setUp();
  const published = omega(["prompt", "version", "--name", "Support triage", "--template", "Different prompt.", "--store", store], dir);
  assert.equal(published.status, 0, published.stderr);
  assert.match(published.stdout, /v1 stored \(prompt_support-triage\)\n$/);
  const latest = await new FilePromptRegistry(store).latestVersion(PROMPT_ID);
  assert.equal(latest.version, 2, "support-triage itself is unchanged");
});

test("node examples/cookbook/10-prompt-versioned-agent/index.mjs --store <file> prints the history and both runs", () => {
  const store = join(tempDir("cookbook-10-main-"), "prompts.json");
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [RECIPE, "--store", store], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // The ids are content hashes, so they are the same on every keyless run; the README quotes them.
  assert.equal(
    run.stdout,
    [
      "published support-triage v1 promptv_eac7f5920498d5a2 and v2 promptv_c8cb0752d7dcc723",
      "diff v1 -> v2: changed $.template",
      "latest (v2): billing",
      "rolled back (v1): Billing should take this one: the customer was charged twice.",
      ""
    ].join("\n")
  );
  assert.equal(JSON.parse(readFileSync(store, "utf8")).versions.length, 3);
});
