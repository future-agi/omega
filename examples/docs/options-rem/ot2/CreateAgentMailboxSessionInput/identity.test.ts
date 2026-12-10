// The derived id comes from the session's content; saving the same content again returns the stored
// session unchanged; an explicit id with different content is a conflict; objective and
// participants are required.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryAgentMailboxStore, createAgentMailboxSession } from "@omega/core";
import { main } from "./identity.ts";

test("a session's id and what saving it again does", async () => {
  const result = await main();
  assert.match(result.derivedId, /^ambs-[0-9a-f]{16}$/);
  assert.deepEqual(result.savedAgain, { sameSession: true, metadata: null }, "the stored session wins");
  assert.equal(result.named, "upload-flake");
  assert.equal(result.conflict, "Agent mailbox session identity conflict for upload-flake");
  assert.equal(result.blank, "Agent mailbox objective is required.");
  assert.equal(result.nobody, "Agent mailbox session requires at least one participant.");
  assert.deepEqual(result.sessions.sort(), [result.derivedId, "upload-flake"].sort());
});

test("without a pinned createdAt, the same content gets a new id each time", async () => {
  const input = { objective: "Fix it", participants: [{ endpoint: { id: "agent:lead" }, role: "main" as const }] };
  const first = createAgentMailboxSession({ ...input, createdAt: "2026-09-25T09:00:00.000Z" });
  const later = createAgentMailboxSession({ ...input, createdAt: "2026-09-25T09:00:01.000Z" });
  assert.notEqual(first.id, later.id);
  assert.equal(first.updatedAt, first.createdAt, "updatedAt defaults to createdAt");
});

test("a chosen id needs the same createdAt to open again", async () => {
  const store = new InMemoryAgentMailboxStore();
  const input = {
    id: "upload-flake", objective: "Fix it", participants: [{ endpoint: { id: "agent:lead" }, role: "main" as const }]
  };
  await store.saveSession({ ...input, createdAt: "2026-09-25T09:00:00.000Z" });
  await assert.rejects(store.saveSession({ ...input, createdAt: "2026-09-25T09:00:01.000Z" }),
    /identity conflict for upload-flake/, "createdAt is part of the identity");
  assert.equal((await store.getSession("upload-flake"))?.objective, "Fix it", "getSession finds it by id");
});
