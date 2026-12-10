// Version prompts: version 1 captures what runs, version 2 changes only the template, the latest run
// shows the model version 2, pinning version 1's id rolls back, and `omega prompt` reads the file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyPromptVersionToAgentSpec } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import {
  SENTENCE,
  V1_TEMPLATE,
  V2_TEMPLATE,
  main as check,
  omegaPrompt,
  runChecked
} from "./version-prompts-check.ts";
import { captureCurrent, main, publishEdit, triage } from "./version-prompts.ts";

const TASK = fileURLToPath(new URL("./version-prompts.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");
const PRELOAD = new URL("../../../_shared/preload.ts", import.meta.url).href;
const V1_ID = "promptv_1d213330e56ef2c6";
const V2_ID = "promptv_176a91d63a855c44";

/**
 * `node --import tsx version-prompts.ts <step>`, the command on the page, run in `dir` as if it were
 * the reader's checkout. The preload's network guard fails the run if anything reaches past loopback.
 */
function pageCommand(step: string, dir: string) {
  return spawnSync(process.execPath, ["--import", TSX, "--import", PRELOAD, TASK, step], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: dir, NODE_NO_WARNINGS: "1", OMEGA_NO_UPDATE_CHECK: "1" }
  });
}

test("the page's commands in order: capture, publish, omega prompt list and diff, then the pinned rollback", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-")));
  const cwd = process.cwd();
  try {
    const captured = pageCommand("capture", dir);
    assert.equal(captured.status, 0, captured.stderr);
    assert.equal(captured.stdout, `v1 ${V1_ID}\n`);
    const published = pageCommand("publish", dir);
    assert.equal(published.status, 0, published.stderr);
    assert.equal(published.stdout, `v2 ${V2_ID}\n`);

    // No --store: the CLI reads .omega/prompts.json in the directory it runs in, where the file wrote.
    const list = omegaPrompt(["list"], dir);
    assert.equal(list.status, 0, list.stderr);
    assert.equal(list.stdout, [
      `${V1_ID} v1 support-triage Support triage instructions`,
      `${V2_ID} v2 support-triage Support triage instructions`,
      ""
    ].join("\n"));
    const diff = omegaPrompt(["diff", "--from", V1_ID, "--to", V2_ID], dir);
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(diff.stdout, "prompt diff changed (1 changes)\nchanged $.template\n");

    // PROMPT_VERSION=<v1 id> with no argument: what the direct run does, in the same directory.
    process.chdir(dir);
    process.env.PROMPT_VERSION = V1_ID;
    const exchange = replyExchange(MODELS.openai, { id: "04", text: SENTENCE }, { system: V1_TEMPLATE });
    const { result, requests } = await withReplay({ exchanges: [exchange] }, () => main());
    assert.equal(requests[0]!.view.system, V1_TEMPLATE, "the rollback shows the model version 1");
    assert.equal(result.version.id, V1_ID);
    assert.equal(result.result.content, SENTENCE);
  } finally {
    process.chdir(cwd);
    delete process.env.PROMPT_VERSION;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each page command adds one version: running capture twice numbers the copy 2", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-")));
  try {
    assert.equal(pageCommand("capture", dir).stdout, `v1 ${V1_ID}\n`);
    const again = pageCommand("capture", dir);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /^v2 promptv_[0-9a-f]{16}\n$/);
    assert.notEqual(again.stdout, `v2 ${V2_ID}\n`, "a store that did not start empty gets other ids");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("version 1 is what runs today; version 2 changes only the template", async (t) => {
  t.mock.method(console, "log", () => {});
  const { v1, v2, diff } = await runChecked();
  assert.equal(v1.version, 1);
  assert.equal(v1.template, V1_TEMPLATE);
  assert.equal(v1.model, MODELS.openai, "a captured version records the agent's model");
  assert.equal(v1.metadata?.agentId, "support-triage");
  assert.equal(v2.version, 2);
  assert.equal(v2.previousVersionId, v1.id);
  assert.deepEqual(diff.changes.map((change) => [change.status, change.path]), [["changed", "$.template"]]);
});

test("the latest run shows the model version 2; pinning version 1 rolls back", async (t) => {
  t.mock.method(console, "log", () => {});
  const { v1, v2, latest, rolledBack } = await runChecked();
  // Each replay exchange asserts the system prompt the model was shown.
  assert.equal(latest.requests[0]!.view.system, V2_TEMPLATE);
  assert.equal(latest.result.version.id, v2.id);
  assert.equal(latest.result.result.content, "billing");
  assert.equal(rolledBack.requests[0]!.view.system, V1_TEMPLATE);
  assert.equal(rolledBack.result.version.id, v1.id);
  assert.equal(rolledBack.result.result.content, SENTENCE);
  // The run's output records the version that ran.
  assert.equal(latest.result.result.metadata?.promptVersionId, v2.id);
  assert.equal(rolledBack.result.result.metadata?.promptVersionId, v1.id);
});

test("omega prompt list and diff read the same file", async (t) => {
  t.mock.method(console, "log", () => {});
  const { v1, v2, list, cliDiff } = await runChecked();
  assert.equal(list.status, 0, list.stderr);
  assert.equal(list.stdout, [
    `${v1.id} v1 support-triage Support triage instructions`,
    `${v2.id} v2 support-triage Support triage instructions`,
    ""
  ].join("\n"));
  assert.equal(cliDiff.status, 0, cliDiff.stderr);
  assert.equal(cliDiff.stdout, "prompt diff changed (1 changes)\nchanged $.template\n");
});

test("the check script prints both runs and the CLI's view of the history", async (t) => {
  const written: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string) => {
    written.push(chunk);
    return true;
  });
  const log = t.mock.method(console, "log", () => {});
  const { v1, v2 } = await check();
  t.mock.restoreAll();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `v2 ${v2.id}: billing`,
    `v1 ${v1.id}: ${SENTENCE}`,
    "$ omega prompt list",
    `$ omega prompt diff --from ${v1.id} --to ${v2.id}`
  ]);
  const printed = written.join("");
  assert.ok(printed.includes(`${v1.id} v1 support-triage Support triage instructions\n${v2.id} v2 support-triage`));
  assert.ok(printed.includes("prompt diff changed (1 changes)\nchanged $.template\n"));
  assert.equal(v1.id, "promptv_1d213330e56ef2c6", "ids are content hashes, stable across runs");
  assert.equal(v2.id, "promptv_176a91d63a855c44");
});

test("a pinned id the store does not hold stops the run before any model call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-"));
  try {
    const store = join(dir, "prompts.json");
    await captureCurrent(store);
    await publishEdit(store);
    await assert.rejects(main(store, "promptv_0000000000000000"), { message: "No prompt version promptv_0000000000000000" });
    const empty = join(dir, "empty.json");
    await assert.rejects(main(empty, undefined), { message: "No prompt version for support-triage" });
    const missing = omegaPrompt(["get", "promptv_0000000000000000", "--store", store], dir);
    assert.equal(missing.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applying a captured version also switches the agent back to the model it recorded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-"));
  try {
    const v1 = await captureCurrent(join(dir, "prompts.json"));
    const moved = { ...triage.spec, model: MODELS.anthropic };
    assert.equal(applyPromptVersionToAgentSpec(moved, v1).model, MODELS.openai);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a version published with omega prompt version is the one the agent runs next", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-hm2-prompts-"));
  try {
    const store = join(dir, "prompts.json");
    await captureCurrent(store);
    await publishEdit(store);
    const template = "Reply with one word: billing, bug, account or other.";
    const published = omegaPrompt([
      "version", "--prompt-id", "support-triage", "--name", "Support triage instructions",
      "--model", "openai:gpt-4o-mini", "--template", template, "--store", store
    ], dir);
    assert.equal(published.status, 0, published.stderr);
    const exchange = replyExchange(MODELS.openai, { id: "03", text: "account" }, { system: template });
    const { result } = await withReplay({ exchanges: [exchange] }, () => main(store, undefined));
    assert.equal(result.version.version, 3);
    assert.equal(result.version.model, MODELS.openai);
    assert.equal(result.result.content, "account");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
