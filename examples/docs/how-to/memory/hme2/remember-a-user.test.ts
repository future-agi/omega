import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ToolExecutionContext } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { InMemoryMemoryStore } from "@omega/memory";
import { ask, bookFromMemory, main, memoryContext, QUESTION, rememberPreference, saveProfileFact } from "./remember-a-user.ts";

const WINDOW = "Seat preference: a window seat on every flight.";
const VEGETARIAN = "Meal preference: vegetarian meals only.";

test("the displayed steps contain the entire tested module, with only public imports", () => {
  const page = readFileSync(new URL("../../../../../docs/public-docs/how-to/memory/remember-a-user.md", import.meta.url), "utf8");
  const source = readFileSync(new URL("./remember-a-user.ts", import.meta.url), "utf8");
  const steps = page.split("<!-- steps -->")[1]!.split("<!-- /steps -->")[0]!;
  const blocks = [...steps.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((match) => match[1]!);
  assert.equal(blocks.length, 4);
  const normalize = (value: string) => value.trim().replace(/\n\s*\n/g, "\n");
  assert.equal(normalize(blocks.join("\n")), normalize(source.split("\n").slice(1).join("\n")));
  assert.doesNotMatch(blocks.join("\n"), /from ["']\./);
});

test("the displayed entry point recalls Alice's profile but none of it for Bob", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { store, model, results } = await main();
  assert.equal(model.calls, 2);
  assert.deepEqual(results[0]!.memoriesRecalled?.map((record) => record.content).sort(), [WINDOW, VEGETARIAN].sort());
  assert.deepEqual(results[1]!.memoriesRecalled ?? [], []);
  assert.match(memoryContext(model.requests[0]!), /window seat/);
  assert.match(memoryContext(model.requests[0]!), /vegetarian/);
  assert.equal(memoryContext(model.requests[1]!), "");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice, new session: Booked a window seat on Friday's flight to Oslo, with a vegetarian meal.",
    `  recalled: [user] ${WINDOW} | [user] ${VEGETARIAN}`,
    "bob, new session: Booked a seat on Friday's flight to Oslo, with the standard meal.",
    "  recalled: nothing"
  ]);
  const profile = await store.list("user");
  assert.equal(profile.length, 2);
  for (const record of profile) {
    assert.equal(record.ownerId, "alice");
    assert.deepEqual(record.tags, ["profile"]);
    assert.equal(record.importance, 0.8);
    assert.equal(typeof record.id, "string");
    assert.equal(typeof record.createdAt, "string");
    assert.equal(typeof record.updatedAt, "string");
  }
});

test("a new session recalls the profile, not the previous session's turn", async () => {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: WINDOW });
  const temporary = "This time I need an aisle seat on the flight.";
  await ask({ store, model: scriptedModel({ turns: ["Noted."] }), userId: "alice", sessionId: "monday", question: temporary });
  const model = scriptedModel({ turns: [bookFromMemory] });
  const result = await ask({ store, model, userId: "alice", sessionId: "tuesday", question: QUESTION });
  assert.deepEqual(result.memoriesRecalled?.map((record) => record.content), [WINDOW]);
  assert.doesNotMatch(memoryContext(model.requests[0]!), /aisle seat/);
  assert.deepEqual(result.memoriesWritten.map((record) => [record.scope, record.ownerId, record.sessionId]), [["session", "alice", "tuesday"]]);
});

test("the displayed remember tool writes all required fields and a later session recalls it", async () => {
  const store = new InMemoryMemoryStore();
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "remember-1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
      "Saved."
    ]
  });
  const result = await ask({ store, model, userId: "carol", sessionId: "monday", question: "Remember my meal preference.", tools: [rememberPreference] });
  assert.equal(model.calls, 2);
  assert.equal(result.toolResults[0]!.ok, true);
  const profile = await store.list("user");
  assert.equal(profile.length, 1);
  assert.deepEqual(result.toolResults[0]!.content, { saved: true, id: profile[0]!.id });
  assert.deepEqual(
    profile.map(({ scope, ownerId, content, tags, importance }) => ({ scope, ownerId, content, tags, importance })),
    [{ scope: "user", ownerId: "carol", content: VEGETARIAN, tags: ["profile"], importance: 0.8 }]
  );
  const later = await ask({ store, model: scriptedModel({ turns: [bookFromMemory] }), userId: "carol", sessionId: "friday", question: QUESTION });
  assert.deepEqual(later.memoriesRecalled?.map((record) => record.content), [VEGETARIAN]);
  if (typeof later.content !== "string") assert.fail("Expected a text reply from the scripted model.");
  assert.match(later.content, /vegetarian meal/);
});

test("the remember tool refuses a run without a signed-in user", async () => {
  const store = new InMemoryMemoryStore();
  const model = scriptedModel({
    turns: [
      { toolCalls: [{ id: "remember-1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
      "Nothing saved to a profile."
    ]
  });
  const result = await ask({ store, model, sessionId: "kiosk", question: "Remember my meal preference.", tools: [rememberPreference] });
  assert.equal(result.toolResults[0]!.ok, true);
  assert.deepEqual(result.toolResults[0]!.content, { saved: false, reason: "No signed-in traveller, so nothing was saved." });
  assert.deepEqual(await store.list("user"), []);
});

test("ask ignores inherited identity without recalling or writing a foreign profile", async () => {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: WINDOW });
  let inheritedReads = 0;
  const model = scriptedModel({ turns: [
    { toolCalls: [{ id: "remember-1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
    "Nothing saved to a profile."
  ] });
  const input = Object.setPrototypeOf({ store, model, sessionId: "kiosk", question: QUESTION, tools: [rememberPreference] }, {
    get userId() { inheritedReads += 1; return "alice"; }
  });
  const result = await ask(input);
  assert.equal(inheritedReads, 0);
  assert.equal(model.calls, 2);
  assert.deepEqual(result.memoriesRecalled ?? [], []);
  for (const request of model.requests) assert.equal(memoryContext(request), "");
  assert.deepEqual(result.toolResults[0]!.content, { saved: false, reason: "No signed-in traveller, so nothing was saved." });
  assert.deepEqual((await store.list("user")).map(({ ownerId, content }) => ({ ownerId, content })), [{ ownerId: "alice", content: WINDOW }]);
  assert.ok(result.memoriesWritten.every((record) => record.ownerId === undefined));
});

test("ask snapshots every own option once, including a changing identity accessor", async () => {
  const store = new InMemoryMemoryStore();
  await saveProfileFact(store, { userId: "alice", content: WINDOW });
  const model = scriptedModel({ turns: [
    { toolCalls: [{ id: "remember-1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
    "Saved."
  ] });
  const reads = { store: 0, model: 0, userId: 0, sessionId: 0, question: 0, tools: 0 };
  const result = await ask({
    get store() { reads.store += 1; return store; },
    get model() { reads.model += 1; return model; },
    get userId() { reads.userId += 1; return reads.userId === 1 ? "bob" : "alice"; },
    get sessionId() { reads.sessionId += 1; return "bob-monday"; },
    get question() { reads.question += 1; return QUESTION; },
    get tools() { reads.tools += 1; return [rememberPreference]; }
  });
  assert.deepEqual(reads, { store: 1, model: 1, userId: 1, sessionId: 1, question: 1, tools: 1 });
  assert.equal(model.calls, 2);
  assert.deepEqual(result.memoriesRecalled ?? [], []);
  assert.equal(memoryContext(model.requests[0]!), "");
  const profile = await store.list("user");
  assert.deepEqual(profile.filter((record) => record.ownerId === "alice").map((record) => record.content), [WINDOW]);
  assert.deepEqual(profile.filter((record) => record.ownerId === "bob").map((record) => record.content), [VEGETARIAN]);
  assert.equal(result.toolResults[0]!.ok, true);
  assert.ok(result.memoriesWritten.every((record) => record.ownerId === "bob"));
});

test("profile writes require own fields and snapshot their accessors once", async () => {
  const store = new InMemoryMemoryStore();
  let inheritedReads = 0;
  const inherited = Object.setPrototypeOf({ content: WINDOW }, {
    get userId() { inheritedReads += 1; return "alice"; }
  }) as Parameters<typeof saveProfileFact>[1]; // Intentionally invalid input at the boundary.
  await assert.rejects(saveProfileFact(store, inherited), /Own userId and content are required/);
  assert.equal(inheritedReads, 0);
  assert.deepEqual(await store.list(), []);
  let userReads = 0;
  let contentReads = 0;
  const saved = await saveProfileFact(store, {
    get userId() { userReads += 1; return userReads === 1 ? "bob" : "alice"; },
    get content() { contentReads += 1; return contentReads === 1 ? WINDOW : VEGETARIAN; }
  });
  assert.equal(userReads, 1);
  assert.equal(contentReads, 1);
  assert.equal(saved.ownerId, "bob");
  assert.equal(saved.content, WINDOW);
});

for (const identity of ["inherited", "own"] as const) {
  test(`the remember tool reads ${identity} context identity safely`, async () => {
    const store = new InMemoryMemoryStore();
    await saveProfileFact(store, { userId: "alice", content: WINDOW });
    let reads = 0;
    const probe = {
      ...rememberPreference,
      execute(input: { preference: string }, context: ToolExecutionContext) {
        const changing = {
          ...context,
          get userId() { reads += 1; return reads === 1 ? "bob" : "alice"; }
        };
        const delegated: ToolExecutionContext = identity === "own" ? changing : Object.create(changing);
        return rememberPreference.execute(input, delegated);
      }
    };
    const model = scriptedModel({ turns: [
      { toolCalls: [{ id: "remember-1", name: "remember_preference", arguments: { preference: VEGETARIAN } }] },
      "Done."
    ] });
    const result = await ask({ store, model, userId: "bob", sessionId: "bob-monday", question: QUESTION, tools: [probe] });
    assert.equal(result.toolResults[0]!.ok, true);
    assert.equal(reads, identity === "own" ? 1 : 0);
    const profile = await store.list("user");
    assert.deepEqual(profile.filter((record) => record.ownerId === "alice").map((record) => record.content), [WINDOW]);
    assert.deepEqual(profile.filter((record) => record.ownerId === "bob").map((record) => record.content), identity === "own" ? [VEGETARIAN] : []);
    if (identity === "inherited") {
      assert.deepEqual(result.toolResults[0]!.content, { saved: false, reason: "No signed-in traveller, so nothing was saved." });
    } else {
      assert.deepEqual(result.toolResults[0]!.content, { saved: true, id: profile.find((record) => record.ownerId === "bob")!.id });
    }
  });
}

test("put requires tags and finite importance; an empty array and zero are valid", async () => {
  const store = new InMemoryMemoryStore();
  const valid = { scope: "user" as const, ownerId: "alice", content: WINDOW, tags: [], importance: 0 };
  const { tags: _tags, ...withoutTags } = valid;
  const { importance: _importance, ...withoutImportance } = valid;
  await assert.rejects(store.put(withoutTags as never), /tags must be an array/);
  await assert.rejects(store.put(withoutImportance as never), /importance must be a number/);
  await assert.rejects(store.put({ ...valid, importance: Infinity }), /importance must be finite/);
  await assert.rejects(store.put({ ...valid, ownerId: "" }), /a user-scoped record must carry ownerId/);
  assert.deepEqual(await store.list(), []);
  const saved = await store.put(valid);
  assert.deepEqual(saved.tags, []);
  assert.equal(saved.importance, 0);
});
