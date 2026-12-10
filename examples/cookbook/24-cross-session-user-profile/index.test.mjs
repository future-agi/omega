// Keyless test for cookbook 24. Run: node --test examples/cookbook/24-cross-session-user-profile/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { ask, bookFromMemory, createModel, memoryContext, QUESTION, rememberPreference, saveProfileFact } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const WINDOW = "Seat preference: a window seat on every flight.";
const VEGETARIAN = "Meal preference: vegetarian meals only.";

async function aliceProfile() {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: WINDOW });
  await saveProfileFact(store, { userId: "alice", content: VEGETARIAN });
  return store;
}

const recalledContents = (result) => (result.memoriesRecalled ?? []).map((record) => record.content);

test("alice's profile reaches a brand-new session; bob's session sees none of it", async () => {
  const store = await aliceProfile();
  const model = createModel();
  const alice = await ask({ store, model, userId: "alice", sessionId: "alice-tuesday", question: QUESTION });
  const bob = await ask({ store, model, userId: "bob", sessionId: "bob-tuesday", question: QUESTION });

  assert.equal(model.calls, 2);

  // What each model call was shown.
  assert.ok(memoryContext(model.requests[0]).includes(`[user] recorded-at=`));
  assert.ok(memoryContext(model.requests[0]).includes(WINDOW));
  assert.ok(memoryContext(model.requests[0]).includes(VEGETARIAN));
  assert.equal(memoryContext(model.requests[1]), "");

  assert.deepEqual(recalledContents(alice).sort(), [VEGETARIAN, WINDOW].sort());
  assert.ok(alice.memoriesRecalled.every((record) => record.scope === "user" && record.ownerId === "alice"));
  assert.equal(bob.memoriesRecalled, undefined);

  assert.equal(alice.content, "Booked a window seat on Friday's flight to Oslo, with a vegetarian meal.");
  assert.equal(bob.content, "Booked a seat on Friday's flight to Oslo, with the standard meal.");

  // Each run still wrote its own question at session scope, owned by the asker.
  assert.deepEqual(
    [...alice.memoriesWritten, ...bob.memoriesWritten].map((record) => [record.scope, record.ownerId, record.sessionId]),
    [["session", "alice", "alice-tuesday"], ["session", "bob", "bob-tuesday"]]
  );
});

test("when both users have a profile, each run is shown only its own user's facts", async () => {
  const store = await aliceProfile();
  const AISLE = "Seat preference: an aisle seat on every flight.";
  const saved = await saveProfileFact(store, { userId: "bob", content: AISLE });
  assert.deepEqual([saved.scope, saved.ownerId, saved.kind], ["user", "bob", "preference"]);

  const model = createModel();
  const alice = await ask({ store, model, userId: "alice", sessionId: "alice-wednesday", question: QUESTION });
  const bob = await ask({ store, model, userId: "bob", sessionId: "bob-wednesday", question: QUESTION });

  assert.ok(!memoryContext(model.requests[0]).includes(AISLE));
  assert.ok(memoryContext(model.requests[1]).includes(AISLE));
  assert.ok(!memoryContext(model.requests[1]).includes(WINDOW));
  assert.ok(!memoryContext(model.requests[1]).includes(VEGETARIAN));
  assert.deepEqual(recalledContents(alice).sort(), [VEGETARIAN, WINDOW].sort());
  assert.deepEqual(recalledContents(bob), [AISLE]);
  assert.match(alice.content, /window seat .* vegetarian meal/);
  assert.match(bob.content, /aisle seat .* the standard meal/);
});

test("what alice said in Monday's session stays in Monday's session; her profile follows her", async () => {
  const store = await aliceProfile();
  const monday = await ask({
    store,
    model: scriptedModel({ id: "scripted-monday", turns: ["Noted."] }),
    userId: "alice",
    sessionId: "alice-monday",
    question: "This time I'd like an aisle seat on the flight."
  });
  assert.deepEqual(monday.memoriesWritten.map((record) => [record.scope, record.sessionId]), [["session", "alice-monday"]]);

  const tuesdayModel = scriptedModel({ id: "scripted-tuesday", turns: [bookFromMemory] });
  const tuesday = await ask({ store, model: tuesdayModel, userId: "alice", sessionId: "alice-tuesday", question: QUESTION });
  assert.ok(!memoryContext(tuesdayModel.requests[0]).includes("aisle seat"));
  assert.ok(!recalledContents(tuesday).some((content) => content.includes("aisle")));
  assert.equal(tuesday.content, "Booked a window seat on Friday's flight to Oslo, with a vegetarian meal.");

  // Back in Monday's session, the session record is recalled alongside the profile.
  const mondayAgain = await ask({
    store,
    model: scriptedModel({ id: "scripted-monday-again", turns: [bookFromMemory] }),
    userId: "alice",
    sessionId: "alice-monday",
    question: QUESTION
  });
  assert.ok(recalledContents(mondayAgain).includes("This time I'd like an aisle seat on the flight."));
  assert.ok(recalledContents(mondayAgain).includes(WINDOW));
});

test("a run without a userId recalls no profile at all", async () => {
  const store = await aliceProfile();
  const model = scriptedModel({ id: "scripted-anonymous", turns: [bookFromMemory] });
  const anonymous = await ask({ store, model, sessionId: "kiosk", question: QUESTION });
  assert.equal(memoryContext(model.requests[0]), "");
  assert.equal(anonymous.content, "Booked a seat on Friday's flight to Oslo, with the standard meal.");
});

test("the agent saves a preference itself with remember_preference, and a later session recalls it", async () => {
  const store = new InMemoryMemoryStore();
  const model = scriptedModel({
    id: "scripted-remember",
    turns: [
      { content: "", toolCalls: [{ id: "call_1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
      "Saved: vegetarian meals from now on."
    ]
  });
  const saving = await ask({
    store,
    model,
    userId: "carol",
    sessionId: "carol-monday",
    question: "I'm vegetarian now, please remember that.",
    tools: [rememberPreference]
  });
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name), ["remember_preference"]);
  assert.equal(saving.toolResults.length, 1);
  assert.equal(saving.toolResults[0].ok, true);
  assert.equal(saving.toolResults[0].content.saved, true);

  const [profile] = await store.list("user");
  assert.deepEqual(
    [profile.scope, profile.ownerId, profile.kind, profile.tags, profile.importance, profile.content],
    ["user", "carol", "preference", ["profile"], 0.8, VEGETARIAN]
  );
  assert.equal(profile.id, saving.toolResults[0].content.id);
  // remember() writes also show up in memoriesWritten, next to the automatic session write.
  assert.deepEqual(saving.memoriesWritten.map((record) => record.scope).sort(), ["session", "user"]);

  const later = await ask({
    store,
    model: scriptedModel({ id: "scripted-carol-later", turns: [bookFromMemory] }),
    userId: "carol",
    sessionId: "carol-friday",
    question: QUESTION
  });
  assert.equal(later.content, "Booked a seat on Friday's flight to Oslo, with a vegetarian meal.");
  const other = await ask({
    store,
    model: scriptedModel({ id: "scripted-dave", turns: [bookFromMemory] }),
    userId: "dave",
    sessionId: "dave-friday",
    question: QUESTION
  });
  assert.equal(other.content, "Booked a seat on Friday's flight to Oslo, with the standard meal.");
});

test("remember_preference refuses when no user is signed in", async () => {
  const store = new InMemoryMemoryStore();
  const model = scriptedModel({
    id: "scripted-remember-anonymous",
    turns: [
      { content: "", toolCalls: [{ id: "call_1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
      "I can't save that without a signed-in traveller."
    ]
  });
  const run = await ask({ store, model, sessionId: "kiosk", question: "Remember I'm vegetarian.", tools: [rememberPreference] });
  assert.deepEqual(run.toolResults[0].content, { saved: false, reason: "No signed-in traveller, so nothing was saved." });
  assert.deepEqual(await store.list("user"), []);
});

test("recall matches words: 'Suggest a lunch spot' does not bring back the vegetarian preference", async () => {
  const store = await aliceProfile();
  const model = scriptedModel({ id: "scripted-lunch", turns: ["Here is a lunch spot."] });
  const lunch = await ask({ store, model, userId: "alice", sessionId: "alice-wednesday", question: "Suggest a lunch spot near the office." });
  assert.ok(!memoryContext(model.requests[0]).includes("vegetarian"));
  assert.ok(!recalledContents(lunch).includes(VEGETARIAN));
});

test("node examples/cookbook/24-cross-session-user-profile/index.mjs prints both bookings", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^alice, new session: Booked a window seat on Friday's flight to Oslo, with a vegetarian meal\.$/m);
  assert.match(run.stdout, /^ {2}recalled: \[user\] Seat preference: a window seat on every flight\. \| \[user\] Meal preference: vegetarian meals only\.$/m);
  assert.match(run.stdout, /^bob, new session: Booked a seat on Friday's flight to Oslo, with the standard meal\.\n {2}recalled: nothing$/m);
});
