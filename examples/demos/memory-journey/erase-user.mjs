#!/usr/bin/env node
// The erase step of the memory journey, on the SDK path that docs/public-docs/how-to/memory/erase-a-users-data.md
// documents (list the store, pick the user's records, verifiablyDeleteMemory each one). `omega chat` keeps no
// user id on its records, so a user's records here are the ones of their chat project (workspace scope), the
// ones their chat sessions wrote (session scope), and any record that names them as owner.
//
//   node erase-user.mjs erase   --store <file> --user <id> --sessions a,b --receipts <dir>
//   node erase-user.mjs rerun   --store <file> --receipts <dir>   (the documented re-run of verified=false receipts)
//   node erase-user.mjs verify  --store <file> --receipts <dir>
//   node erase-user.mjs readlog --store <file> --receipts <dir>
//   (--verbose prints one line per record; the default prints the first few and a count)
//
// Every line it prints is value-free: ids, counts and verdicts, not a record's content.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../../..");
const core = await import(pathToFileURL(path.join(repo, "packages/core/dist/index.js")).href);
const { FileMemoryStore, verifiablyDeleteMemory, memoryDeletionReceiptToJson, summarizeMemoryDeletionReceipt } = core;

const argv = process.argv.slice(2);
const mode = argv[0];
const flag = (name) => {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
};
const storePath = path.resolve(flag("--store") ?? ".omega/chat-memory.json");
const receipts = path.resolve(flag("--receipts") ?? ".omega/erase-receipts");
const store = new FileMemoryStore(storePath, { graph: true });
const verbose = argv.includes("--verbose");
const SHOWN = 4; // receipt lines shown before the count, unless --verbose

function receiptFiles() {
  try {
    return readdirSync(receipts).filter((name) => name.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

if (mode === "erase") {
  const user = flag("--user");
  if (!user) throw new Error("--user is required");
  const sessions = new Set((flag("--sessions") ?? "").split(",").filter(Boolean));
  const records = (await store.list()).filter(
    (record) => record.ownerId === user || record.workspaceId === user || (record.sessionId && sessions.has(record.sessionId)),
  );
  mkdirSync(receipts, { recursive: true });
  console.log(`erase request for user ${user}: ${records.length} record(s) found in ${path.basename(storePath)}`);
  const write = (id, json) => writeFileSync(path.join(receipts, `${id}.json`), `${JSON.stringify(json, null, 2)}\n`, { mode: 0o644 });
  let verified = 0, shownFailed = 0;
  for (const record of records) {
    const receipt = await verifiablyDeleteMemory(store, record.id, { reason: `erasure request from ${user}`, requestedBy: user });
    write(record.id, memoryDeletionReceiptToJson(receipt));
    if (receipt.verified) verified += 1;
    // Every unverified receipt is shown (up to SHOWN), so the screen carries what a user sees.
    const show = verbose || (!receipt.verified && shownFailed++ < SHOWN) || (receipt.verified && records.indexOf(record) < 2);
    if (show) console.log(`  ${summarizeMemoryDeletionReceipt(receipt)}`);
  }
  const unverified = records.length - verified;
  console.log(`receipts: ${records.length} written, ${verified} verified=true, ${unverified} verified=false`);
  // A receipt reads verified=false while another live record holds the same text (the keyed copy rule,
  // erasure-known-limits.md). omega chat stores a remembered fact twice (OME-1134), so the first copy erased reads so.
  if (unverified > 0) console.log(`${unverified} receipt(s) read verified=false: an identical copy was still stored when that record was erased; run \`erase-user.mjs rerun\` once every copy is gone`);
  process.exitCode = records.length === 0 ? 1 : unverified === 0 ? 0 : 3;
} else if (mode === "rerun") {
  // The documented re-run (erasure-known-limits.md): erase each id whose receipt read verified=false once more, after
  // every copy is gone; the verify then compares the kept MAC and reads verified=true. The re-run receipt replaces the first.
  const user = flag("--user") ?? "the user";
  const write = (id, json) => writeFileSync(path.join(receipts, `${id}.json`), `${JSON.stringify(json, null, 2)}\n`, { mode: 0o644 });
  const pending = receiptFiles().map((name) => JSON.parse(readFileSync(path.join(receipts, name), "utf8"))).filter((receipt) => receipt.verified !== true);
  let good = 0;
  for (const [i, first] of pending.entries()) {
    const again = await verifiablyDeleteMemory(store, first.recordId, { reason: `erasure request from ${user} (re-run)`, requestedBy: user });
    if (again.verified) good += 1;
    write(first.recordId, { ...memoryDeletionReceiptToJson(again), rerun: true });
    if (verbose || i < SHOWN || !again.verified) console.log(`  re-run ${summarizeMemoryDeletionReceipt(again)}`);
    // What a user sees for a receipt that still fails: the receipt's own reason (a stock sentence with no record text).
    if (!again.verified) console.log(`    reason: ${memoryDeletionReceiptToJson(again).auditVerificationReason ?? "none given"}`);
  }
  if (!verbose && pending.length > SHOWN) console.log(`  … ${pending.length - SHOWN} more re-run receipt(s) in ${path.basename(receipts)}/`);
  console.log(`re-run: ${pending.length} erase(s), ${good} verified=true`);
  process.exitCode = good === pending.length ? 0 : 1;
} else if (mode === "verify") {
  const files = receiptFiles();
  let good = 0;
  for (const name of files) {
    const receipt = JSON.parse(readFileSync(path.join(receipts, name), "utf8"));
    const absent = (await store.get(receipt.recordId)) == null;
    // A re-run receipt (rerun: true) has deleted=false: the record was gone before it; its verify still has to pass.
    const ok = receipt.verified === true && (receipt.deleted === true || receipt.rerun === true) && absent;
    if (ok) good += 1;
    if (verbose || !ok || files.indexOf(name) < SHOWN) console.log(`  receipt ${receipt.recordId}: verified=${receipt.verified} record-absent=${absent} ${ok ? "✓" : "✗"}`);
  }
  console.log(`receipt check: ${good}/${files.length} verified`);
  process.exitCode = files.length > 0 && good === files.length ? 0 : 1;
} else if (mode === "readlog") {
  const erased = new Set(receiptFiles().map((name) => name.replace(/\.json$/, "")));
  const entries = await store.readAccessLog({});
  const naming = entries.filter((entry) => (entry.ids ?? []).some((id) => erased.has(id)));
  const kinds = [...new Set(entries.map((entry) => entry.kind))].sort();
  const eraseEntries = entries.filter((entry) => /erase|delete|redact/i.test(String(entry.kind)));
  console.log(`read log: ${entries.length} entr${entries.length === 1 ? "y" : "ies"} (kinds: ${kinds.join(", ")})`);
  console.log(`read log: ${naming.length} entr${naming.length === 1 ? "y names" : "ies name"} an erased record; erase entries: ${eraseEntries.length}`);
  process.exitCode = naming.length === 0 ? 0 : 1;
} else {
  console.error("usage: erase-user.mjs erase|rerun|verify|readlog --store <file> [--user <id> --sessions a,b] --receipts <dir>");
  process.exitCode = 2;
}
