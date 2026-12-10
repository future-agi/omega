// 2 · Memory across sessions — what the runtime writes on its own, and what you write on purpose.
//   node docs/developer-guide/examples/02-memory-cross-session.mjs
//
// Chapter 2 makes four claims about memory that outlives one conversation. This file asserts each:
//   1. The runtime's automatic writes are SESSION-scoped, whatever the policy's `scopes` says.
//      `scopes` is what recall reads. A new session for the same user recalls none of those writes.
//   2. To remember a user across sessions, write a record at scope "user" with `ownerId` set to the
//      run's `userId`. Recall admits it for that user only, and for no run without a `userId`.
//   3. `namespace` does not separate records. The writing agent's id does.
//   4. The SQLite stores open asynchronously: `await Store.open(path)`, path first.

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createOmega,
  createMemoryRecord,
  EchoModelProvider,
  InMemoryMemoryStore,
  SqliteMemoryStore,
  SqliteVectorMemoryStore
} from "@omega/core";

/** One agent shape for every section. It recalls session AND user scope, and retains both turns. */
const assistant = (id = "assistant", policy = {}) => ({
  id,
  name: id,
  instructions: "You are a helper.",
  model: "echo",
  memory: { enabled: true, scopes: ["session", "user"], writeUserMessages: true, writeAssistantMessages: true, topK: 5, ...policy }
});
const appFor = (memory, agents) => createOmega({ providers: [new EchoModelProvider()], memory, agents });
/** The receipt worth asserting: was the fact placed in the context window the model saw? */
const inContext = (out, text) => out.messages.some((m) => JSON.stringify(m).includes(text));

// ── 1. Automatic writes stay in their session ────────────────────────────────────────────────
{
  const memory = new InMemoryMemoryStore();
  const agent = assistant();
  const app = appFor(memory, [agent]);
  const monday = await app.runtime.run(agent, { input: "my blood type is AB negative", sessionId: "monday", userId: "alice" });
  const scopes = [...new Set(monday.memoriesWritten.map((record) => record.scope))];
  assert.deepEqual(scopes, ["session"], "automatic writes are session-scoped even when the policy lists user scope");

  const sameSession = await app.runtime.run(agent, { input: "what is my blood type?", sessionId: "monday", userId: "alice" });
  const nextSession = await app.runtime.run(agent, { input: "what is my blood type?", sessionId: "tuesday", userId: "alice" });
  assert.equal(inContext(sameSession, "AB negative"), true, "the same session recalls its own turns");
  assert.equal(inContext(nextSession, "AB negative"), false, "a new session does not see the old session's turns");
  console.log(`automatic writes    -> scope ${scopes.join(",")}; same session recalls: ${inContext(sameSession, "AB negative")}; new session recalls: ${inContext(nextSession, "AB negative")}`);
}

// ── 2. Remembering a user: an explicit user-scoped record ─────────────────────────────────────
{
  const memory = new InMemoryMemoryStore();
  const agent = assistant();
  const app = appFor(memory, [agent]);
  // Your application decides what is worth keeping about a user: a settings page, an onboarding
  // form, or a tool the agent calls. No agentId on the record, so any agent recalling user scope
  // for alice can read it; set agentId to keep it to one agent.
  const fact = await memory.put(createMemoryRecord({
    scope: "user", ownerId: "alice", kind: "preference", tags: ["profile"], importance: 0.8,
    content: "Alice's blood type is AB negative"
  }));

  const alice = await app.runtime.run(agent, { input: "what is my blood type?", sessionId: "wednesday", userId: "alice" });
  const bob = await app.runtime.run(agent, { input: "what is my blood type?", sessionId: "thursday", userId: "bob" });
  const anonymous = await app.runtime.run(agent, { input: "what is my blood type?", sessionId: "friday" });
  assert.deepEqual(alice.memoriesRecalled?.map((record) => record.id), [fact.id], "alice recalls her fact in a brand-new session");
  assert.equal(inContext(bob, "AB negative"), false, "bob never sees alice's user-scoped record");
  assert.equal(inContext(anonymous, "AB negative"), false, "a run without a userId recalls no user-scoped record");
  console.log(`user-scoped record  -> alice, new session: ${inContext(alice, "AB negative")}; bob: ${inContext(bob, "AB negative")}; no userId: ${inContext(anonymous, "AB negative")}`);
}

// ── 3. namespace is not a record boundary; the agent id is ────────────────────────────────────
{
  const memory = new InMemoryMemoryStore();
  const teamA = assistant("assistant", { namespace: "team-a" });
  const teamB = assistant("assistant", { namespace: "team-b" });
  const auditor = assistant("auditor");
  const app = appFor(memory, [teamA, auditor]);
  await app.runtime.run(teamA, { input: "the vault combination is 7741", sessionId: "s1", userId: "u1" });

  const otherNamespace = await app.runtime.run(teamB, { input: "what is the vault combination?", sessionId: "s1", userId: "u1" });
  const otherAgent = await app.runtime.run(auditor, { input: "what is the vault combination?", sessionId: "s1", userId: "u1" });
  assert.equal(inContext(otherNamespace, "7741"), true, "namespace filters shared blocks only, not records");
  assert.equal(inContext(otherAgent, "7741"), false, "automatic writes carry the writing agent's id");
  console.log(`namespace vs agent  -> same agent id, other namespace recalls: ${inContext(otherNamespace, "7741")}; other agent id recalls: ${inContext(otherAgent, "7741")}`);
}

// ── 4. SQLite stores: open() is async and takes the path first; this example closes and reopens the file ────────
const dir = mkdtempSync(join(tmpdir(), "omega-guide-xsession-"));
try {
  for (const Store of [SqliteVectorMemoryStore, SqliteMemoryStore]) {
    const path = join(dir, `${Store.name}.db`);
    const writer = await Store.open(path);
    await writer.put(createMemoryRecord({
      scope: "user", ownerId: "alice", tags: ["profile"], importance: 0.8, content: "Alice's blood type is AB negative"
    }));
    await writer.close();

    // A second store over the same file shares nothing in memory with the first, so a recall here
    // proves the record made the round trip through SQLite.
    const reader = await Store.open(path);
    const agent = assistant();
    const out = await appFor(reader, [agent]).runtime.run(agent, { input: "what is my blood type?", sessionId: "next-week", userId: "alice" });
    assert.equal(inContext(out, "AB negative"), true, `${Store.name}: a reopened store recalls the user-scoped record`);
    await reader.close();
    console.log(`${Store.name.padEnd(23)} -> reopened file, alice in a new session recalls: ${inContext(out, "AB negative")}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("OK  session memory is per session; a user-scoped record follows the user");
