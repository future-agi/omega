// The Ollama embedder with no network: a stand-in fetch answers Ollama's /api/embed.
import assert from "node:assert/strict";
import { main } from "./ollama-embedder.js";

const AXES: Record<string, number> = { cancel: 0, subscription: 0, refunds: 1, refund: 1, money: 1, password: 2 };
/** One concept axis per known word, padded to nomic-embed-text's 768 numbers. */
const embed = (text: string) =>
  (text.toLowerCase().match(/[a-z]+/g) ?? []).reduce((sum, word) => {
    const axis = AXES[word];
    if (axis !== undefined) sum[axis] = (sum[axis] ?? 0) + 1;
    return sum;
  }, new Array<number>(768).fill(0));

/** A stand-in Ollama: one vector per input text, in order. It records the bodies it receives. */
function standIn() {
  const bodies: Array<{ model: string; input: string[]; keep_alive?: string }> = [];
  const impl = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { model: string; input: string[]; keep_alive?: string };
    bodies.push(body);
    return Response.json({ model: body.model, embeddings: body.input.map(embed) });
  }) as typeof fetch;
  return { impl, bodies };
}

if (process.argv.includes("--example")) {
  await main(standIn().impl);
} else {
const { test } = await import("node:test");

test("the example finds the refunds page and prints its id", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { impl, bodies } = standIn();
  const found = await main(impl);
  assert.deepEqual(found.map((doc) => doc.id), ["refunds"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["refunds"]);
  assert.equal(bodies[0]?.keep_alive, "10m");
  assert.ok(bodies[0]?.input.every((text) => text.startsWith("search_document: ")));
  assert.ok(bodies.at(-1)?.input.every((text) => text.startsWith("search_query: ")));
});

test("a failed call warns with the status and code only and the run still returns", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  t.mock.method(console, "log", () => {});
  const failing = (async () => new Response("private body", { status: 503 })) as typeof fetch;
  await main(failing);
  assert.ok(warn.mock.calls.length > 0);
  assert.equal(warn.mock.calls[0]?.arguments[0], "ollama embed failed: 503 http_error");
});
}
