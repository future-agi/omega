// Known issues, "Memory": each test asserts what the code does today. Its name says what a user
// should expect instead, then what happens today.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createOmega } from "@omega/core";
import {
  InMemoryMemoryStore,
  createMemoryPromotionQueue,
  writeInstitutionalMemory
} from "@omega/memory";

test("a session's records stay with the user who wrote them, and a run with no user id recalls none of them", async () => {
  const store = new InMemoryMemoryStore();
  const assistant = agent({
    id: "assistant",
    name: "Assistant",
    instructions: "Help the customer.",
    memory: "session"
  });
  const app = createOmega({ agents: [assistant], memory: store });
  const owners = (run: { memoriesRecalled?: readonly { ownerId?: string }[] }) =>
    [...new Set((run.memoriesRecalled ?? []).map((record) => record.ownerId ?? "(none)"))];

  await app.run("My card ending 4242 was charged twice.", { sessionId: "chat-7", userId: "alice" });

  // Another user who names the session is filtered out...
  const bob = await app.run("Was my card charged twice?", { sessionId: "chat-7", userId: "bob" });
  assert.deepEqual(owners(bob), []);
  // ...and so is a run that names the session and no user.
  const anonymous = await app.run("Was my card charged twice?", { sessionId: "chat-7" });
  assert.deepEqual(owners(anonymous), []);
  assert.ok(!(anonymous.memoriesRecalled ?? []).some((record) => record.content.includes("4242")));

  // The records that run wrote, with no owner, do not reach a named user of the session.
  const carol = await app.run("Was my card charged twice?", { sessionId: "chat-7", userId: "carol" });
  assert.deepEqual(owners(carol), []);
  // Alice still recalls her own.
  const alice = await app.run("Was my card charged twice?", { sessionId: "chat-7", userId: "alice" });
  assert.deepEqual(owners(alice), ["alice"]);
});

test("a promotion queue survives a restart through exportState, and ids continue instead of starting again", async () => {
  const store = new InMemoryMemoryStore();
  const reviewer = { kind: "human" as const, id: "maria@example.com" };
  const before = createMemoryPromotionQueue();
  before.propose({ content: "Refunds over $500 need a second approver.", proposedBy: { kind: "agent", id: "support" } });
  const pending = before.propose({ content: "Invoices are net-45.", proposedBy: { kind: "agent", id: "billing" } });
  const decided = before.decide({ candidateId: "mpq_0001", verdict: "approve", reviewer, authenticatedCaller: { id: reviewer.id } });
  const written = await writeInstitutionalMemory(store, decided, { tenancy: { orgId: "acme" } });

  // A new process restores the saved state: the pending candidate and the chain are back.
  const after = createMemoryPromotionQueue({ state: JSON.parse(JSON.stringify(before.exportState())) });
  assert.equal(after.get(pending.id)?.status, "pending");
  assert.deepEqual(after.receipts(), before.receipts());
  // The first new candidate does not reuse the id the stored institutional record cites.
  const fresh = after.propose({ content: "Ship on Tuesdays only.", proposedBy: { kind: "human", id: "lee" } });
  const institutional = written.metadata?.institutional as { candidateId: string };
  assert.notEqual(fresh.id, institutional.candidateId);
});
