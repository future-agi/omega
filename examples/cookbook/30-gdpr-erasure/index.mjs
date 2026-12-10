/**
 * Cookbook 30: GDPR erasure. A customer asks a shop to delete what it holds about her. You find
 * every memory record she owns, erase each one verifiably, keep a receipt that proves what was
 * removed without keeping the data, send records that only mention her to a person for review,
 * erase a reviewed record from the command line, and show that the agent can no longer recall it.
 *
 * `verifiablyDeleteMemory` removes the record and the links that point at it, scrubs the content
 * from the store's operation log, then re-reads the store to check. A plain `delete(id)` leaves the
 * content in that log on disk. Backups and exports you made earlier are outside erasure.
 *
 * Keyless by default: a scripted model plays the assistant. With OMEGA_LIVE_VERTEX=1 Gemini on
 * Vertex AI answers instead: two model calls, one before and one after the erasure. The store is a
 * JSON file in a temporary directory, and the command-line step runs the repo's built CLI.
 *
 *     node examples/cookbook/30-gdpr-erasure/index.mjs
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "@omega/core";
import { FileMemoryStore, createMemoryRecord, memoryDeletionReceiptToJson, memorySnapshotBundleToJson, verifiablyDeleteMemory } from "@omega/memory";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { liveOrScripted } from "@omega/core/testing";

export const PHONE = "+351 912 345 678";
export const REQUEST = { ownerId: "alice", names: ["Alice Martins"], reason: "GDPR Art. 17 request REQ-88", requestedBy: "dpo@shop.test" };

// 1. The assistant keeps the contact details customers give it, so its store and runs keep personal data as
//    written (redactPii: false; by default memory writes mask it). Every user message is stored as a session
//    record owned by the run's userId; recall covers that session and the user's own records, in .omega/memory.json.
export const ASSISTANT = {
  name: "Shop assistant",
  instructions: "Help the customer with their orders. Use what you remember about them.",
  memory: { enabled: true, scopes: ["session", "user"], writeUserMessages: true, topK: 5 }
};

/** Everything the store holds for `dir` (records, operation log, links) as one string, read THROUGH the store: the file is sealed at rest. */
export async function storeText(dir) {
  const store = openStore(dir);
  return JSON.stringify({ records: await store.list(), operations: await store.listOperations(), links: await store.listLinks() });
}

export function openStore(dir) {
  mkdirSync(join(dir, ".omega"), { recursive: true });
  return new FileMemoryStore(join(dir, ".omega", "memory.json"), { writeGate: { redactPii: false } });
}

function answerFromMemory(request) {
  const phone = request.messages[0].content.match(/\+\d{3} \d{3} \d{3} \d{3}/);
  return { content: phone ? `I have ${phone[0]} on file for you.` : "I don't have a phone number on file for you." };
}

export function createModel() {
  const turns = ["Noted. I will text you when order 5521 ships.", answerFromMemory];
  return liveOrScripted({ scripted: { id: "scripted-shop", turns }, maxCalls: 2 });
}

export async function chat(store, model, input, { userId = "alice", sessionId = "chat-1" } = {}) {
  return runAgent({ ...ASSISTANT, model: model.id }, input, { providers: [model], memory: store, memoryWriteGate: { redactPii: false }, run: { userId, sessionId } });
}

// 2. What else the store holds: two profile notes she owns, linked as contradicting each other; a
//    support note that names her but belongs to the support workspace; another customer's note.
export async function seedStore(store) {
  const profile = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: "Alice Martins prefers email at alice.martins@example.com.", tags: ["profile"], importance: 0.6 }));
  const older = await store.put(createMemoryRecord({ scope: "user", ownerId: "alice", content: "Alice Martins prefers phone calls.", tags: ["profile"], importance: 0.4 }));
  await store.createLink({ sourceId: profile.id, targetId: older.id, kind: "contradicts" });
  await store.put(createMemoryRecord({ scope: "workspace", workspaceId: "support", content: "Alice Martins reported the invoice bug on 12 September.", tags: [], importance: 0.5 }));
  await store.put(createMemoryRecord({ scope: "user", ownerId: "bob", content: "Bob prefers SMS.", tags: [], importance: 0.5 }));
}

export async function writeBackup(store, file) {
  writeFileSync(file, JSON.stringify(memorySnapshotBundleToJson(await store.exportSnapshot({ label: "nightly" }))));
}

// 3. Find her data. `list()` with no scope or identity is an admin read across every tenant, which is what an
//    erasure needs. Records she owns are erased. A record owned by someone else that names her is
//    returned for review: deleting it would also delete other people's information.
export async function findSubjectData(store, { ownerId, names }) {
  const records = await store.list();
  const owned = records.filter((record) => record.ownerId === ownerId);
  const review = records.filter((record) => record.ownerId !== ownerId && names.some((name) => record.content.includes(name)));
  return { owned, review };
}

// 4. Erase and keep receipts. A receipt holds a keyed digest of the content, not the content, so the
//    log proves what was erased without keeping it. Check `found`: a wrong id also reads verified.
export async function eraseSubject(store, request, { logFile }) {
  const { owned, review } = await findSubjectData(store, request);
  const receipts = [];
  for (const record of owned) {
    const receipt = await verifiablyDeleteMemory(store, record.id, { reason: request.reason, requestedBy: request.requestedBy });
    if (!receipt.found || !receipt.verified || receipt.auditContentResidual) {
      throw new Error(`Erasure of ${record.id} is incomplete: ${JSON.stringify(memoryDeletionReceiptToJson(receipt))}`);
    }
    appendFileSync(logFile, `${JSON.stringify(memoryDeletionReceiptToJson(receipt))}\n`);
    receipts.push(receipt);
  }
  return { receipts, review };
}

// 5. A person reviews the support note and erases it from the command line. The CLI opens the same
//    .omega/memory.json in its working directory and prints the receipt as JSON.
const CLI = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));

export function eraseWithCli(dir, recordId, { reason, requestedBy }) {
  const env = { ...process.env, HOME: join(dir, "home"), OMEGA_NO_UPDATE_CHECK: "1" };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  mkdirSync(env.HOME, { recursive: true });
  const args = ["memory", "delete", recordId, "--verify", "--reason", reason, "--requested-by", requestedBy, "--json"];
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`omega memory delete exited ${run.status}: ${run.stderr}`);
  return JSON.parse(run.stdout).receipt;
}

if (isMain(import.meta.url)) {
  const dir = tempDir("omega-gdpr-");
  const store = openStore(dir);
  const model = createModel();

  const first = await chat(store, model, `My phone number is ${PHONE}. Text me when order 5521 ships.`);
  console.log(`before: the assistant stored ${first.memoriesWritten.length} message from alice`);
  await seedStore(store);
  await writeBackup(store, join(dir, "backup.json"));

  const { receipts, review } = await eraseSubject(store, REQUEST, { logFile: join(dir, "erasure-log.jsonl") });
  for (const receipt of receipts) {
    console.log(`erased ${receipt.scope} record: keyed digest ${receipt.contentSha256?.length} hex, links cascaded ${receipt.cascadedLinkIds.length}, audit entries redacted ${receipt.auditEntriesRedacted}, verified ${receipt.verified}`);
  }
  for (const record of review) console.log(`for review (${record.scope} record, not hers): ${record.content}`);

  const cli = eraseWithCli(dir, review[0].id, { reason: `${REQUEST.reason}, reviewed`, requestedBy: REQUEST.requestedBy });
  console.log(`cli: erased ${cli.scope} record, found ${cli.found}, verified ${cli.verified}`);

  const after = await chat(openStore(dir), model, "What phone number do you have for me?");
  console.log("after:", after.content);
  // memory.json is sealed at rest, so it is read through the store; backup.json is a plain export.
  const inBackup = readFileSync(join(dir, "backup.json"), "utf8").includes(PHONE);
  console.log(`phone number in .omega/memory.json: ${(await storeText(dir)).includes(PHONE)}; in backup.json: ${inBackup}`);
}
