// Clearing a conversation: its records are deleted, another conversation's are kept, and the next
// turn in the cleared session recalls nothing and is shown nothing of it. A plain delete leaves the
// turn's text in the file's operation log, which is why the page links to "Erase a user's data".
import assert from "node:assert/strict";
import { createDecipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, tripAssistant } from "./clear-a-conversation.ts";

const MODEL = "openai:gpt-4o-mini";

test("a cleared conversation is forgotten; another conversation is kept", async () => {
  const exchanges = [
    replyExchange(MODEL, { id: "01", text: "Noted: 07:40 from gate B12." }),
    replyExchange(MODEL, { id: "02", text: "Noted: the Grande in Porto." }),
    replyExchange(MODEL, { id: "03", text: "I have nothing noted about your flight." })
  ];
  const { result, requests } = await withReplay({ exchanges }, () => main());
  const { path, cleared, after } = result;
  try {
    // Each turn stored the user's message and the answer: two records.
    assert.equal(cleared, 2);
    // The next turn in trip-1 recalls nothing, and the model is not shown the old turn.
    assert.deepEqual(after.memoriesRecalled ?? [], []);
    assert.doesNotMatch(requests[2]!.view.system, /B12/);

    const left = await new FileMemoryStore(path).list("session");
    const bySession = left.map((record) => [record.sessionId, record.content]).sort();
    assert.deepEqual(bySession, [
      ["trip-1", "I have nothing noted about your flight."],
      ["trip-1", "Which gate does my flight leave from?"],
      ["trip-2", "My hotel in Porto is the Grande."],
      ["trip-2", "Noted: the Grande in Porto."]
    ]);

    // A plain delete removes the records from recall, not from the file: its operation log still
    // holds the text of the put and of the delete.
    assert.match(openSealedStore(path), /gate B12/);
  } finally {
    await rm(dirname(path), { recursive: true, force: true });
  }
});

test("topK caps what one run recalls, not what the store keeps", async () => {
  const store = new InMemoryMemoryStore();
  for (let n = 1; n <= 8; n += 1) {
    await store.put({
      scope: "session", sessionId: "trip-1", tags: [], importance: 0.5,
      content: `Flight detail ${n}: seat ${n}A.`
    });
  }
  // More records match than topK: 5 keeps, so the agent's recall first asks the model which to keep.
  // The reply names the five that recall ranked highest, and the answer call comes second.
  const exchanges = [
    replyExchange(MODEL, { id: "select", text: "[m1]\n[m2]\n[m3]\n[m4]\n[m5]" }, {
      userIncludes: ["Choose the 5 memories most useful for answering the question."]
    }),
    replyExchange(MODEL, { id: "01", text: "Your seats are noted." })
  ];
  const run = { sessionId: "trip-1" };
  const { result } = await withReplay({ exchanges }, () =>
    runAgent(tripAssistant, "Which seat is my flight?", { memory: store, run })
  );
  assert.equal(result.memoriesRecalled?.length, 5);
  // The eight records plus the two this turn wrote: nothing was dropped to honour topK.
  assert.equal((await store.list("session")).length, 10);
});

/** The text of a store file: the sealed envelope is decrypted with the neighbouring keyfile. */
function openSealedStore(file: string): string {
  const raw = readFileSync(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64"), Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
