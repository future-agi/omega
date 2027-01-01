// "Build a chatbot that remembers": one test per step. A recorded reply cannot read memory, so each
// test checks what the model was shown (the memory block in its system prompt, its tools, its tool
// results) as well as what the chatbot printed and what the store holds.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createMemoryScopeRef,
  createMemoryWriteGate,
  createProviderFromModel,
  FileMemoryStore,
  runAgent,
  SqliteVectorMemoryStore,
  verifiablyDeleteMemory,
  type GuardDetector,
  type RunOutput
} from "@future-agi/omega-core";
import { readMemoryStoreText } from "../../../../packages/cli/src/memory-store-reader.test-helper.ts";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@future-agi/omega-core/testing";
import { assistant as firstAssistant, main as step1, send } from "./01-remember-the-conversation.ts";
import { assistant, remember } from "./02-remember-the-user.ts";
import { EMAIL, EXAMPLE_KEY, TURN, screenWrites } from "./03-keep-secrets-out.ts";
import { copyMemory } from "./04-switch-the-store.ts";
import { eraseUser } from "./05-erase-a-user.ts";
import { main as checkpoint, maskIds, memoryBlock, printMemoryBlocks, STEPS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  AISLE,
  ANSWER,
  BOOK,
  FLIGHT,
  MAYA_BOOKED,
  MAYA_SAVED,
  MEAL,
  NOTED,
  NOTHING,
  PLAIN_BOOKED,
  SAM_BOOKED,
  SEAT,
  SECRETS_ANSWER,
  STEP1,
  step3
} from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "chatbot-test-"));
  dirs.push(dir);
  return dir;
};

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("checkpoint 1: the second turn recalls the first from the file; another conversation recalls nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    `trip-1 maya: ${FLIGHT}`,
    `trip-1 bot:  ${NOTED} (recalled 0)`,
    "trip-1 maya: When does my flight leave, and from which gate?",
    `trip-1 bot:  ${ANSWER} (recalled 2)`,
    "trip-2 maya: When does my flight leave?",
    `trip-2 bot:  ${NOTHING} (recalled 0)`
  ]);
  assert.equal(requests.length, 3);
  const instructions = firstAssistant(MODELS.openai).spec.instructions;
  assert.equal(requests[0]!.view.system, instructions, "turn 1: the file was empty, nothing recalled");
  const recalled = memoryBlock(requests[1]!.view.system);
  assert.match(recalled, /^Memory context:\nCurrent date \(UTC\): \d{4}-\d{2}-\d{2}\.\n/);
  assert.ok(recalled.includes(`[session] said-at=`) && recalled.includes(FLIGHT) && recalled.includes(NOTED));
  assert.deepEqual(requests[1]!.view.messages.map((m) => m.role), ["user"], "memory is in the system prompt, not the history");
  assert.doesNotMatch(requests[2]!.view.system, /Relevant memory|Lisbon|B12/, "trip-2 recalls nothing from trip-1");
});

test("checkpoint 1 memory: the page's memory block is the one the model was sent, with its ids masked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const blocks = await printMemoryBlocks("1");
  assert.equal(blocks.length, 1, "only the second turn recalled anything");
  assert.deepEqual(lines(log), [maskIds(blocks[0]!)]);
  assert.ok(!/(ctxv|mem)_[0-9a-f]/.test(maskIds(blocks[0]!)), "no id that changes between runs is printed");
  assert.ok(blocks[0]!.includes(FLIGHT) && blocks[0]!.includes(NOTED));
});

test("step 1: every turn is two session records owned by maya, in a sealed file the store reads", async (t) => {
  t.mock.method(console, "log", () => {});
  const file = join(tempDir(), "memory.json");
  const { result } = await withReplay({ exchanges: STEP1 }, () => step1(undefined, file));
  const records = await new FileMemoryStore(file).list();
  assert.equal(records.length, 6);
  assert.ok(records.every((record) => record.scope === "session" && record.ownerId === "maya"));
  assert.deepEqual([...new Set(records.map((record) => record.sessionId))], ["trip-1", "trip-2"]);
  assert.ok(readFileSync(file, "utf8").startsWith('{"omegaMemoryEncrypted":1'), "sealed at rest: the file is an envelope");
  assert.ok(!readFileSync(file, "utf8").includes(FLIGHT), "no clear text on disk");
  assert.ok(records.some((record) => record.content.includes(FLIGHT)), "the store reads it back");
  assert.equal((result as RunOutput[])[0]!.sessionId, "trip-1");
});

test("checkpoint 2: maya's preferences reach her new conversation, and never sam's", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    `maya-monday: ${MAYA_SAVED}`,
    `  saved: {"saved":true,"fact":"${MEAL}"}`,
    `  saved: {"saved":true,"fact":"${SEAT}"}`,
    `maya-friday: ${MAYA_BOOKED}`,
    `  recalled: ${SEAT} | ${MEAL}`,
    `sam-friday: ${PLAIN_BOOKED}`,
    "  recalled: nothing"
  ]);
  assert.equal(requests.length, 4);
  for (const request of requests) assert.deepEqual(request.view.tools, ["remember"]);
  const maya = memoryBlock(requests[2]!.view.system);
  assert.ok(maya.includes("[user] ") && maya.includes(MEAL) && maya.includes(SEAT));
  assert.ok(!maya.includes("I'm vegetarian"), "Monday's session records stay in Monday's conversation");
  assert.ok(!maya.includes(MAYA_SAVED), "nor does the chatbot's Monday answer");
  assert.ok(!maya.includes("[session]"), "no session record at all: only her user records");
  assert.equal(memoryBlock(requests[3]!.view.system), "", "sam's model is shown nothing of maya's");
});

test("step 2: remember saves a user record owned by the signed-in user, and refuses without one", async (t) => {
  t.mock.method(console, "log", () => {});
  const refused = await remember.execute({ fact: MEAL }, { userId: undefined } as never);
  assert.deepEqual(refused, { saved: false, reason: "No signed-in user." });
  const file = join(tempDir(), "memory.json");
  const { main } = await import("./02-remember-the-user.ts");
  const { STEP2 } = await import("./replies.ts");
  await withReplay({ exchanges: STEP2 }, () => main(undefined, file));
  const profile = await new FileMemoryStore(file).list("user");
  assert.deepEqual(
    profile.map((record) => [record.scope, record.ownerId, record.kind, record.content]),
    [["user", "maya", "preference", MEAL], ["user", "maya", "preference", SEAT]]
  );
});

test("checkpoint 3: the key never reaches the file, and the email is stored masked", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    'saved: {"saved":true,"fact":"Manager: [REDACTED:pii.email]"}',
    'saved: {"saved":true,"fact":"AWS key: [REDACTED:secret.aws-access-key-id]"}',
    `bot: ${SECRETS_ANSWER}`,
    "memory.json holds:",
    "  [user] Manager: [REDACTED:pii.email]",
    "  [user] AWS key: [REDACTED:secret.aws-access-key-id]",
    "  [session] Remember that my manager is [REDACTED:pii.email], and my AWS key is [REDACTED:secret.aws-access-key-id].",
    `  [session] ${SECRETS_ANSWER}`,
    "key on disk: false, email: false"
  ]);
  const shown = requests[1]!.view.toolResults.map((result) => result.output).join("\n");
  assert.ok(!shown.includes(EXAMPLE_KEY) && !shown.includes(EMAIL), "the tool results show the stored copies");
  // The gate protects memory, not the conversation: the user's message reached the model as typed.
  assert.ok(requests[0]!.view.messages.some((m) => m.role === "user" && m.text.includes(EXAMPLE_KEY)));
});

// The second request's tool results differ from checkpoint 3's below, so its expectations are dropped.
const step3Replies = () => step3(TURN.text, EMAIL, EXAMPLE_KEY).map((e, i) => (i === 0 ? e : { ...e, request: { ...e.request, expect: {} } }));

test("step 3: with the defaults and no wrapper, the turn and the key fact are refused and the email is stored masked", async (t) => {
  t.mock.method(console, "log", () => {});
  const file = join(tempDir(), "memory.json");
  const store = new FileMemoryStore(file);
  const provider = () => createProviderFromModel(MODELS.openai);
  await withReplay({ exchanges: step3Replies() }, () => send(assistant(MODELS.openai), store, TURN, provider()));
  const onDisk = readMemoryStoreText(file);
  assert.ok(!onDisk.includes(EXAMPLE_KEY) && !onDisk.includes(EMAIL), "the default screens keep both out of the file");
  assert.deepEqual(
    (await store.list()).map((record) => `[${record.scope}] ${record.content}`).sort(),
    [`[session] ${SECRETS_ANSWER}`, "[user] Manager: [REDACTED:pii.email]"]
  );
});

test("step 3: with both screens off, the same turn writes the key and the email to disk", async (t) => {
  t.mock.method(console, "log", () => {});
  const file = join(tempDir(), "memory.json");
  const store = new FileMemoryStore(file, { writeGate: false });
  const provider = () => createProviderFromModel(MODELS.openai);
  await withReplay({ exchanges: step3Replies() }, () =>
    runAgent(assistant(MODELS.openai), TURN.text, { providers: [provider()], memory: store, memoryWriteGate: false, run: { sessionId: TURN.sessionId, userId: TURN.userId } })
  );
  const onDisk = readMemoryStoreText(file);
  assert.ok(onDisk.includes(EXAMPLE_KEY) && onDisk.includes(EMAIL), "with writeGate: false and memoryWriteGate: false a store stores what it is given");
});

test("step 3: screenWrites keeps the gate's findings on the record, never the raw value", async () => {
  const file = join(tempDir(), "memory.json");
  const store = screenWrites(new FileMemoryStore(file));
  const saved = await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.5, content: `Manager: ${EMAIL}` });
  assert.equal(saved.content, "Manager: [REDACTED:pii.email]");
  const guard = JSON.stringify(saved.metadata);
  assert.ok(guard.includes("pii.email") && !guard.includes(EMAIL));
  assert.deepEqual(await store.search({ text: "manager", scopes: ["user"], ownerId: "maya" }).then((hits) => hits.map((hit) => hit.record.content)), ["Manager: [REDACTED:pii.email]"]);
});

test("step 3: a detector that crashes blocks the write but masks nothing, so screenWrites stores the text as typed", async () => {
  const crashes: GuardDetector = { id: "crashes", class: "secret", scan: () => { throw new Error("pattern engine failed"); } };
  const gate = createMemoryWriteGate({ extraDetectors: [crashes] });
  const text = "My frequent-flyer password is tulip42.";
  const screened = gate.screen({ scope: createMemoryScopeRef({ id: "user", scope: "user" }), content: { text } });
  assert.equal(screened.blocked, true, "the gate fails closed");
  assert.deepEqual(screened.findings.map((f) => f.class), ["detector-error"]);
  assert.equal(screened.content.text, text, "nothing was masked");
  const saved = await screenWrites(new FileMemoryStore(join(tempDir(), "memory.json")), gate).put({ scope: "user", ownerId: "maya", tags: [], importance: 0.5, content: text });
  assert.equal(saved.content, text, "so the page tells readers who add detectors to check screened.blocked");
});

test("checkpoint 4: the file and the database recall the same records, and the model sees the same prompt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    `memory.json  recalled: ${SEAT} | ${MEAL}`,
    `             bot: ${MAYA_BOOKED}`,
    `memory.db    recalled: ${SEAT} | ${MEAL}`,
    `             bot: ${MAYA_BOOKED}`,
    "same records recalled from both stores: true"
  ]);
  assert.equal(requests.length, 4);
  assert.ok(memoryBlock(requests[2]!.view.system).includes(MEAL));
  assert.equal(requests[2]!.view.system, requests[3]!.view.system, "byte for byte, memory block included");
});

test("step 4: copyMemory keeps ids and timestamps, so a search returns identical results", async () => {
  const dir = tempDir();
  const file = new FileMemoryStore(join(dir, "memory.json"));
  await file.put({ scope: "user", ownerId: "maya", tags: ["profile"], importance: 0.8, content: MEAL });
  await file.put({ scope: "user", ownerId: "maya", tags: ["profile"], importance: 0.8, content: SEAT });
  await file.put({ scope: "user", ownerId: "sam", tags: ["profile"], importance: 0.8, content: AISLE });
  const database = await SqliteVectorMemoryStore.open(join(dir, "memory.db"));
  try {
    await copyMemory(file, database);
    assert.deepEqual(await database.list(), await file.list());
    const query = { text: BOOK, scopes: ["user" as const], ownerId: "maya" };
    const [fromFile, fromDatabase] = [await file.search(query), await database.search(query)];
    assert.equal(fromFile.length, 2, "sam's record is not admitted for maya");
    assert.equal(JSON.stringify(fromDatabase), JSON.stringify(fromFile));
  } finally {
    await database.close();
  }
});

test("checkpoint 5: maya is erased with receipts; sam is still remembered", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  const printed = lines(log);
  assert.equal(printed.length, 7);
  for (const line of printed.slice(0, 4)) assert.match(line, /^erased a (user|session) record: sha256 [0-9a-f]{12}, verified true$/);
  assert.deepEqual(printed.slice(4), [
    `maya, new conversation: ${PLAIN_BOOKED}`,
    `sam, new conversation: ${SAM_BOOKED}`,
    '"vegetarian" anywhere in memory.json: false'
  ]);
  const { receipts } = result as { receipts: { found: boolean; verified: boolean; auditContentResidual: boolean }[] };
  assert.ok(receipts.every((r) => r.found && r.verified && !r.auditContentResidual));
  assert.equal(memoryBlock(requests[4]!.view.system), "", "maya's model is shown nothing");
  assert.ok(memoryBlock(requests[5]!.view.system).includes(AISLE), "sam's model is shown his preference");
  assert.equal(STEPS["5"]![0].length, 6);
});

test("step 5: a plain delete leaves the text in the file; eraseUser does not", async () => {
  const dir = tempDir();
  const plain = new FileMemoryStore(join(dir, "plain.json"));
  const record = await plain.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: MEAL });
  await plain.delete(record.id);
  assert.ok(readMemoryStoreText(join(dir, "plain.json")).includes("vegetarian"), "the operation log keeps it");

  const erased = new FileMemoryStore(join(dir, "erased.json"));
  await erased.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: MEAL });
  await erased.put({ scope: "user", ownerId: "sam", tags: [], importance: 0.8, content: AISLE });
  assert.equal((await eraseUser(erased, "maya")).length, 1);
  assert.ok(!readMemoryStoreText(join(dir, "erased.json")).includes("vegetarian"));
  assert.deepEqual((await erased.list()).map((r) => r.ownerId), ["sam"]);
});

test("step 5: erasing through the screenWrites wrapper cannot scrub the log, so eraseUser stops", async () => {
  const store = new FileMemoryStore(join(tempDir(), "memory.json"));
  await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: MEAL });
  await assert.rejects(eraseUser(screenWrites(store), "maya"), /Erasure of .* is incomplete/);
});

test("step 5: SQLite + vector keeps no operation log, so its receipt is clean and eraseUser completes", async () => {
  const store = await SqliteVectorMemoryStore.open(join(tempDir(), "memory.db"));
  try {
    const record = await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: MEAL });
    const receipt = await verifiablyDeleteMemory(store, record.id);
    assert.deepEqual([receipt.found, receipt.verified, receipt.auditContentResidual], [true, true, false]);
    await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: SEAT });
    assert.equal((await eraseUser(store, "maya")).length, 1);
    assert.deepEqual(await store.list("user"), []);
  } finally {
    await store.close();
  }
});

test("step 5: on a store that cannot scrub its operation log, the receipt says so and eraseUser stops", async () => {
  // screenWrites passes on only four MemoryStore methods, so through it the file store's log cannot be scrubbed.
  const store = screenWrites(new FileMemoryStore(join(tempDir(), "memory.json")));
  const record = await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: MEAL });
  const receipt = await verifiablyDeleteMemory(store, record.id);
  assert.deepEqual([receipt.found, receipt.verified, receipt.auditContentResidual], [true, false, true]);
  await store.put({ scope: "user", ownerId: "maya", tags: [], importance: 0.8, content: SEAT });
  await assert.rejects(eraseUser(store, "maya"), /Erasure of .* is incomplete/);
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
  assert.equal(BOOK, "Book my seat on Friday's flight to Oslo and order my meal.");
});
