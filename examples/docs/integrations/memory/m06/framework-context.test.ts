// Context for a prompt holds only what the query admits. Conversation memory returns a session's
// exchanges in the order they were written, whatever the next input says, and never crosses from
// one chat session into another.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { contextFor, main, sessionHistory } from "./framework-context.ts";

test("the prompt context and each session's history are what the example prints", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    system: "- Refunds are issued within 30 days.",
    history: {
      monday: [
        "Human: My name is Ana.",
        "AI: Hello, Ana.",
        "Human: Which invoices need a second signature?",
        "AI: Invoices above 50,000 USD."
      ].join("\n"),
      tuesday: ""
    }
  });
});

test("context is gated by the query's tenant ids", async () => {
  const store = new InMemoryMemoryStore();
  const fact = { scope: "user" as const, tags: [], importance: 0.5 };
  await store.put({ ...fact, ownerId: "ana", content: "Ana's invoices go to billing@ana-studio.example." });
  await store.put({ ...fact, ownerId: "ben", content: "Ben's invoices go to accounts@ben-co.example." });
  const context = await contextFor(store, { text: "Where do my invoices go?", scopes: ["user"], ownerId: "ben" });
  // A store's put masks personal data by default, so Ben's address is stored masked.
  assert.equal(context, "- Ben's invoices go to [REDACTED:pii.email].");
});

test("load returns every exchange oldest first, although none shares a word with the next input", async () => {
  const store = new InMemoryMemoryStore();
  const chat = sessionHistory(store, "chat-1");
  await chat.save("My name is Ana.", "Hello, Ana.");
  await chat.save("Which invoices need a second signature?", "Invoices above 50,000 USD.");
  await chat.save("Book the Lisbon trip.", "Booked for May.");
  // The next input would be "Thanks, that's all.": a search for it matches none of the three.
  assert.deepEqual(await store.search({ text: "Thanks, that's all.", scopes: ["session"], sessionId: "chat-1" }), []);
  assert.deepEqual((await chat.load()).split("\n").filter((line) => line.startsWith("Human:")), [
    "Human: My name is Ana.",
    "Human: Which invoices need a second signature?",
    "Human: Book the Lisbon trip."
  ]);
  assert.equal(await chat.load(1), "Human: Book the Lisbon trip.\nAI: Booked for May.", "the last exchange only");
});

test("a session's exchanges carry its id, and another session loads none of them", async () => {
  const store = new InMemoryMemoryStore();
  await sessionHistory(store, "chat-1").save("Hello", "Hi there.");
  await store.put({ scope: "user", ownerId: "ana", content: "Human: Hello", tags: [], importance: 0.5 });
  const [saved] = await store.list("session");
  assert.equal(saved?.sessionId, "chat-1");
  assert.equal(await sessionHistory(store, "chat-2").load(), "");
  assert.equal(await sessionHistory(store, "chat-1").load(), "Human: Hello\nAI: Hi there.", "no user record");
});
