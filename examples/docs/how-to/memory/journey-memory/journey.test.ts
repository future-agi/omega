// The journey's outcome: the section with the token is refused and the rest is stored, an agent run
// and a new process both recall the fact, and erasing the user leaves verified receipts and no records.
// Each --fail mode prints one plain line for the step it breaks, and --inspect prints a receipt without text.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FileMemoryStore, memoryDeletionReceiptToJson } from "@omega/memory";
import { readStoreText } from "../hme1/erase-a-users-data.ts";
import {
  checkReceipt, demoToken, eraseUser, FACT, handbook, ingestHandbook, main, MISSING_QUESTION, parseArgs, readStoreKey,
  recallFromFile, recallInAgent, recallInNewProcess, tokenPieces, USER, VERIFY_CALL
} from "./journey.ts";

// The stores here keep their key in the keyfile beside them: a key exported by the caller is not used.
delete process.env.OMEGA_MEMORY_FILE_KEY;

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));
const SCRIPT = fileURLToPath(new URL("./journey.ts", import.meta.url));
const STEP_LINES = [
  "STEP 1 ingest: 3 chunks stored, 1 refused (secret)",
  "STEP 2 store: 3 records for user u-demo, 0 pieces of the token stored",
  "STEP 3 agent run: the recalled fact was in the model's prompt=true",
  "STEP 4 restart: new process (new pid) recalled the fact=true",
  "STEP 5 erase: 3 receipts, verified=true, 0 records left for user u-demo"
];

const KEY_MISSING_LINE =
  "STEP 4 restart: refused, the store's key file is missing (key_missing). Restore memory.json.key or set OMEGA_MEMORY_FILE_KEY.";
const NO_RECALL_LINE =
  "STEP 3 agent run: no stored fact matched, recalled=false. Check the userId, scope and session the fact was written under, or store the fact first.";
const UNVERIFIED_LINE =
  /^STEP 5 erase: receipt for mem_[0-9a-f-]{36} verified=false \(digest mismatch\)\. Re-run the erase and compare the receipt against the original text\.$/;

/** Runs the documented command with extra arguments, as a reader would. */
function runScript(...args: string[]) {
  return runScriptWith(process.env, ...args);
}

function runScriptWith(env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync(process.execPath,
    ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", SCRIPT, ...args], { cwd: REPO, encoding: "utf8", env });
}

/** No stack frame, no Node internals and no piece of the token on either stream. */
function assertPlainOutput(run: { stdout: string; stderr: string }) {
  for (const text of [run.stdout, run.stderr]) {
    assert.doesNotMatch(text, /^\s*at /m, "a stack frame was printed");
    assert.equal(text.includes("node:internal"), false, "a Node internal frame was printed");
    assert.equal(text.includes("MemoryFileKeyError"), false, "the error class was printed in place of its code");
    for (const piece of tokenPieces()) assert.equal(text.includes(piece), false, "a piece of the token was printed");
  }
}

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "omega-journey-test-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Every file of the store directory as written, plus the sealed store file opened with its keyfile. */
async function storeTexts(dir: string) {
  const texts = [];
  for (const name of await readdir(dir)) texts.push(await readFile(join(dir, name), "utf8"));
  texts.push(await readStoreText(join(dir, "memory.json")));
  return texts;
}

test("the documented command prints the five STEP lines and nothing else", () => {
  const run = runScript();
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), STEP_LINES);
  assert.equal(run.stdout.includes(demoToken()), false);
  for (const piece of tokenPieces()) assert.equal(run.stdout.includes(piece) || run.stderr.includes(piece), false);
});

test("main returns what each STEP line reports", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withDir(async (dir) => {
    const out = await main(dir);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), STEP_LINES);
    assert.deepEqual(out.ingest, { stored: 3, refused: ["secret"] });
    assert.notEqual(out.restart.pid, process.pid);
    assert.equal(out.left, 0);
  });
});

test("with the secret, no part of the token reaches a record or a store file", async () => {
  await withDir(async (dir) => {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    assert.deepEqual(await ingestHandbook(store), { stored: 3, refused: ["secret"] });
    const texts = await storeTexts(dir);
    const opened = texts.at(-1)!;
    assert.match(opened, /Visitors park in bay C/, "the opened store file holds the stored sections");
    assert.match(opened, /Office hours/);
    assert.doesNotMatch(opened, /Deploy access/, "the section with the token is refused whole");
    const token = demoToken();
    const pieces = [token, ...token.split("."), ...tokenPieces(), ...tokenPieces(8)];
    for (const text of [...texts, JSON.stringify(await store.list())]) {
      for (const piece of pieces) assert.equal(text.includes(piece), false, "a piece of the token was stored");
    }
    assert.equal(handbook().filter((section) => section.text.includes(token)).length, 1);
  });
});

test("an agent run and a new process recall the fact from the same file", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "memory.json");
    await ingestHandbook(new FileMemoryStore(file));
    const { result, inPrompt } = await recallInAgent(new FileMemoryStore(file));
    assert.equal(inPrompt, true);
    assert.equal(result.content, `Visitors park in ${FACT}.`);
    assert.ok(result.memoriesRecalled?.some((record) => String(record.content).includes(FACT)));
    assert.deepEqual(await recallFromFile(file), { recalled: true });
    const child = recallInNewProcess(file);
    assert.deepEqual({ recalled: child.recalled, samePid: child.pid === process.pid }, { recalled: true, samePid: false });
  });
});

test("each erasure receipt is verified and holds a keyed digest of the erased text, not the text", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "memory.json");
    const store = new FileMemoryStore(file);
    await ingestHandbook(store);
    const before = new Map((await store.list()).map((record) => [record.id, String(record.content)]));
    const { receipts, verified } = await eraseUser(store);
    assert.equal(verified, true);
    assert.equal(receipts.length, 3);
    const key = await readStoreKey(file);
    const subkey = createHmac("sha256", key).update("omega.memory.erased-digest.v1/contentSha256").digest();
    for (const receipt of receipts) {
      const json = memoryDeletionReceiptToJson(receipt);
      assert.equal(json.protocol, "omega-memory-deletion/v0");
      assert.deepEqual([json.found, json.deleted, json.verified, json.auditContentResidual], [true, true, true, false]);
      assert.equal("content" in json, false);
      const sha = createHash("sha256").update(before.get(receipt.recordId)!).digest("hex");
      assert.equal(receipt.contentSha256, createHmac("sha256", subkey).update(sha).digest("hex"));
    }
    assert.equal((await new FileMemoryStore(file).list()).filter((record) => record.ownerId === USER).length, 0);
    const opened = await readStoreText(file);
    for (const text of before.values()) assert.equal(opened.includes(text), false, "an erased text is left in the store file");
    for (const section of ["Office hours", "Visitors park", "noodle bar"]) assert.equal(opened.includes(section), false);
  });
});

test("a new process that cannot open the store reports the key error's code, not a throw", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "memory.json");
    await ingestHandbook(new FileMemoryStore(file));
    await rm(`${file}.key`);
    assert.deepEqual(await recallFromFile(file), { recalled: false, error: "key_missing" });
    const child = recallInNewProcess(file);
    assert.deepEqual({ recalled: child.recalled, error: child.error }, { recalled: false, error: "key_missing" });
  });
});

test("--fail key-missing prints one plain STEP 4 line and exits 1", () => {
  const run = runScript("--fail", "key-missing");
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [...STEP_LINES.slice(0, 3), KEY_MISSING_LINE]);
  assert.equal(run.stderr, "");
  assertPlainOutput(run);
});

test("--fail no-recall prints recalled=false and an answer from no memory, and exits 1", () => {
  const run = runScript("--fail", "no-recall");
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    ...STEP_LINES.slice(0, 2),
    NO_RECALL_LINE,
    'STEP 3 answer: "I do not know." from no memory'
  ]);
  assert.equal(run.stderr, "");
  assertPlainOutput(run);
});

test("the no-recall question matches no stored record, so the prompt holds no memory context", async () => {
  await withDir(async (dir) => {
    const store = new FileMemoryStore(join(dir, "memory.json"));
    await ingestHandbook(store);
    assert.deepEqual(await store.search({ text: MISSING_QUESTION, scopes: ["user"], ownerId: USER, limit: 3 }), []);
    const { result, inPrompt } = await recallInAgent(store, MISSING_QUESTION);
    assert.deepEqual([result.memoriesRecalled?.length ?? 0, inPrompt, result.content], [0, false, "I do not know."]);
  });
});

test("--fail unverified prints verified=false (digest mismatch) for one receipt and exits 1", () => {
  const run = runScript("--fail", "unverified");
  assert.equal(run.status, 1, run.stderr);
  const lines = run.stdout.trim().split("\n");
  assert.deepEqual(lines.slice(0, 4), STEP_LINES.slice(0, 4));
  assert.equal(lines.length, 5);
  assert.match(lines[4]!, UNVERIFIED_LINE);
  assert.equal(run.stderr, "");
  assertPlainOutput(run);
});

test("--inspect prints one receipt as JSON with ids, flags and a digest prefix, and no content", () => {
  const run = runScript("--inspect");
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split("\n");
  assert.deepEqual(lines.slice(0, 5), STEP_LINES);
  assert.equal(lines.at(-1), `verify: ${VERIFY_CALL}`);
  const receipt = JSON.parse(lines.slice(5, -1).join("\n"));
  assert.deepEqual(Object.keys(receipt), [
    "protocol", "recordId", "found", "deleted", "verified", "digestPrefix", "cascadedLinkIds", "auditEntriesRedacted"
  ]);
  assert.equal(receipt.protocol, "omega-memory-deletion/v0");
  assert.match(receipt.recordId, /^mem_[0-9a-f-]{36}$/);
  assert.deepEqual([receipt.found, receipt.deleted, receipt.verified], [true, true, true]);
  assert.match(receipt.digestPrefix, /^[0-9a-f]{12}$/);
  assert.equal(run.stdout.includes('"content'), false, "a content field was printed");
  for (const section of handbook()) assert.equal(run.stdout.includes(section.text), false, "a section's text was printed");
  for (const text of ["Visitors park", "Office hours", "noodle bar"]) assert.equal(run.stdout.includes(text), false);
  assert.equal(run.stderr, "");
  assertPlainOutput(run);
});

test("checkReceipt passes each real receipt and fails a changed digest or another text", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "memory.json");
    const store = new FileMemoryStore(file);
    await ingestHandbook(store);
    const key = await readStoreKey(file);
    const { receipts, erasedTexts } = await eraseUser(store);
    for (const receipt of receipts) {
      assert.deepEqual(checkReceipt(receipt, erasedTexts.get(receipt.recordId)!, key), { verified: true });
      assert.deepEqual(checkReceipt(receipt, "another text", key), { verified: false, reason: "digest mismatch" });
    }
    const first = receipts[0]!;
    const changed = { ...first, contentSha256: `${first.contentSha256![0] === "0" ? "1" : "0"}${first.contentSha256!.slice(1)}` };
    assert.deepEqual(checkReceipt(changed, erasedTexts.get(first.recordId)!, key), { verified: false, reason: "digest mismatch" });
    assert.deepEqual(checkReceipt({ ...first, verified: false }, erasedTexts.get(first.recordId)!, key),
      { verified: false, reason: "not erased" });
  });
});

test("with OMEGA_MEMORY_FILE_KEY set, the journey and --fail key-missing print the same lines", () => {
  const env = { ...process.env, OMEGA_MEMORY_FILE_KEY: randomBytes(32).toString("base64") };
  const plain = runScriptWith(env);
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(plain.stdout.trim().split("\n"), STEP_LINES);
  const refused = runScriptWith(env, "--fail", "key-missing");
  assert.equal(refused.status, 1, refused.stderr);
  assert.deepEqual(refused.stdout.trim().split("\n"), [...STEP_LINES.slice(0, 3), KEY_MISSING_LINE]);
  assert.equal(refused.stderr, "");
  assertPlainOutput(refused);
});

test("an unknown option exits 2 and lists the modes", () => {
  assert.deepEqual(parseArgs(["--fail", "key-missing", "--inspect"]), { options: { fail: "key-missing", inspect: true } });
  const run = runScript("--fail", "nothing");
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.match(run.stderr, /--fail key-missing\|no-recall\|unverified/);
  assertPlainOutput(run);
});

test("every --fail mode prints its failure line with a next step after the fact", () => {
  const failureLine = { "key-missing": /^STEP 4 restart: refused, /, "no-recall": /^STEP 3 agent run: /, unverified: /^STEP 5 erase: / };
  for (const [mode, prefix] of Object.entries(failureLine)) {
    const run = runScript("--fail", mode);
    assert.equal(run.status, 1, run.stderr);
    const line = run.stdout.trim().split("\n").find((printed) => prefix.test(printed));
    assert.ok(line !== undefined, `${mode}: no failure line was printed`);
    assert.match(line, /\. (Restore|Check|Re-run) [^.]+(\.[^.]+)*\.$/, `${mode}: the failure line names no next step`);
  }
});

test("a receipt that fails on its digest points at the receipt, and any other failure points at the erase", async () => {
  const { receiptNextStep } = await import("./journey.ts") as { receiptNextStep?: (reason?: string) => string };
  assert.equal(typeof receiptNextStep, "function", "journey.ts exports no next step for a receipt");
  assert.equal(receiptNextStep!("digest mismatch"), "Re-run the erase and compare the receipt against the original text.");
  assert.equal(receiptNextStep!("not erased"), "Re-run the erase.");
  assert.equal(receiptNextStep!(undefined), "Re-run the erase.");
});
