// Pins the lines the page's "What the model sees" block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./seats-model-view.ts";

const SYSTEM = [
  "system: Pick one free seat for the traveller.",
  "",
  "Memory context (<version>, estimated 12 tokens):",
  "Relevant memory: facts you already know about this user and their organization, each tagged with its source record. Answer from them, and do not say you have no information when one of them answers the question. If records conflict, the one with the newest written= date is current:",
  "- [mem:<id>] [user] score=4.50 reason=Hybrid retrieval matched 2 keyword tokens with importance and recency reranking. written=<time> Ada wants a window seat, never a middle seat."
];
const MESSAGES = [
  "tools: find_seats",
  "user: I fly TP123 tomorrow.",
  "assistant: Noted: TP123 tomorrow.",
  "user: Pick a seat on TP123 for me."
];

test("both requests carry instructions, memory, history and tools; the second adds the result", async () => {
  assert.deepEqual((await main()).join("\n").split("\n"), [
    "request 1: gpt-4o-mini",
    ...SYSTEM,
    ...MESSAGES,
    "",
    "request 2: gpt-4o-mini",
    ...SYSTEM,
    ...MESSAGES,
    'tool result call_01: {"free":["14A","14B","22C"]}'
  ]);
});
