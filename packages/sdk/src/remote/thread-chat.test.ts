import { expect, it } from "vitest";
import { connect } from "./index.js";

type Chat = {
  get(threadId: unknown, options?: unknown): Promise<unknown>;
  send(threadId: unknown, message: unknown, options?: unknown): Promise<unknown>;
  edit(threadId: unknown, turnId: unknown, message: unknown, options?: unknown): Promise<unknown>;
  retry(threadId: unknown, runId: unknown, options?: unknown): Promise<unknown>;
};

function fixture(status = 200) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const body = status < 300 ? { protocol: "studio-chat/1", threadId: "t", id: "run-1", marker: status }
    : { error: { code: "invalid_request", message: "Bad message", details: { field: "message" } } };
  const client = connect("https://agent.example", { token: "fixture-token", fetch: async (url, init) => {
    calls.push({ url, init }); return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  } });
  const chat = (client.threads as unknown as { chat: Chat }).chat;
  return { calls, chat, body };
}
const headersOf = (init?: RequestInit) => new Headers(init?.headers);
const bodyOf = (init?: RequestInit) => JSON.parse(String(init!.body));
const base = "https://agent.example/studio/v1/threads";

it("get reads the chat view, encodes the thread id and sends leaf only when given", async () => {
  const { calls, chat, body } = fixture();
  const signal = new AbortController().signal;
  expect(await chat.get("a b/c")).toEqual(body);
  expect(await chat.get("t", { leaf: "run/1", signal })).toEqual(body);
  expect(calls.map((call) => call.url)).toEqual([`${base}/a%20b%2Fc/chat`, `${base}/t/chat?leaf=run%2F1`]);
  expect(calls[0]!.init).toMatchObject({ method: "GET" });
  expect(calls[1]!.init).toMatchObject({ signal });
});

it("send posts the message and omits absent fields", async () => {
  const { calls, chat, body } = fixture();
  expect(await chat.send("t", "hello")).toEqual(body);
  expect(calls[0]!.url).toBe(`${base}/t/chat/messages`);
  expect(calls[0]!.init).toMatchObject({ method: "POST" });
  expect(bodyOf(calls[0]!.init)).toEqual({ message: "hello" });
  expect(headersOf(calls[0]!.init).has("idempotency-key")).toBe(false);
  expect(headersOf(calls[0]!.init).get("prefer")).toBe("respond-early");
});

it("send keeps null after and null preset distinct from absent, and sends model and preset", async () => {
  const { calls, chat } = fixture();
  await chat.send("t", "hi", { after: null, preset: null });
  await chat.send("t", "hi", { after: "run-9", model: "m-1", preset: { id: "p", version: 2 } });
  expect(bodyOf(calls[0]!.init)).toEqual({ message: "hi", after: null, preset: null });
  expect(bodyOf(calls[1]!.init)).toEqual({ message: "hi", after: "run-9", model: "m-1", preset: { id: "p", version: 2 } });
});

it("writes send an idempotency key and ask for a background answer", async () => {
  const { calls, chat } = fixture(202);
  const signal = new AbortController().signal;
  await chat.send("t", "hi", { background: true, idempotencyKey: "k1", signal });
  await chat.edit("t", "turn 1", "new", { background: true, idempotencyKey: "k2" });
  await chat.retry("t", "run 1", { background: true, idempotencyKey: "k3" });
  for (const call of calls) expect(headersOf(call.init).get("prefer")).toBe("respond-async");
  expect(calls.map((call) => headersOf(call.init).get("idempotency-key"))).toEqual(["k1", "k2", "k3"]);
  expect(calls[0]!.init).toMatchObject({ signal });
  expect(calls[1]!.url).toBe(`${base}/t/chat/turns/turn%201/edit`);
  expect(calls[2]!.url).toBe(`${base}/t/chat/replies/run%201/retry`);
});

it("edit and retry send their bodies", async () => {
  const { calls, chat } = fixture();
  await chat.edit("t", "u1", "again", { model: "m", preset: null });
  await chat.edit("t", "u1", "again");
  await chat.retry("t", "r1");
  await chat.retry("t", "r1", { model: "m", preset: { id: "p" } });
  expect(calls.map((call) => bodyOf(call.init))).toEqual([
    { message: "again", model: "m", preset: null }, { message: "again" }, {},
    { model: "m", preset: { id: "p" } }
  ]);
  expect(calls.every((call) => call.init?.method === "POST")).toBe(true);
});

it("reads own fields only", async () => {
  const { calls, chat } = fixture();
  await chat.send("t", "hi", Object.create({ model: "inherited" }));
  expect(bodyOf(calls[0]!.init)).toEqual({ message: "hi" });
});

const longest = "x".repeat(32000);
const refusals: Array<[string, (chat: Chat) => Promise<unknown>]> = [
  ["get empty id", (c) => c.get("")], ["get number id", (c) => c.get(1)], ["get ill-formed id", (c) => c.get("\ud800")],
  ["get empty leaf", (c) => c.get("t", { leaf: "" })], ["get null leaf", (c) => c.get("t", { leaf: null })],
  ["get unknown option", (c) => c.get("t", { extra: 1 })], ["get bad signal", (c) => c.get("t", { signal: "x" })],
  ["get null options", (c) => c.get("t", null)],
  ["send empty id", (c) => c.send("", "m")], ["send non-string message", (c) => c.send("t", 5)],
  ["send blank message", (c) => c.send("t", "  \n")], ["send empty message", (c) => c.send("t", "")],
  ["send long message", (c) => c.send("t", longest + "x")],
  ["send empty after", (c) => c.send("t", "m", { after: "" })], ["send number after", (c) => c.send("t", "m", { after: 1 })],
  ["send empty model", (c) => c.send("t", "m", { model: "" })], ["send model with space", (c) => c.send("t", "m", { model: "a b" })],
  ["send long model", (c) => c.send("t", "m", { model: "x".repeat(201) })], ["send null model", (c) => c.send("t", "m", { model: null })],
  ["send string preset", (c) => c.send("t", "m", { preset: "p" })], ["send preset empty id", (c) => c.send("t", "m", { preset: { id: "" } })],
  ["send preset no id", (c) => c.send("t", "m", { preset: {} })], ["send preset extra", (c) => c.send("t", "m", { preset: { id: "p", name: "n" } })],
  ["send preset version 0", (c) => c.send("t", "m", { preset: { id: "p", version: 0 } })],
  ["send preset fractional version", (c) => c.send("t", "m", { preset: { id: "p", version: 1.5 } })],
  ["send preset array", (c) => c.send("t", "m", { preset: [] })],
  ["send unknown option", (c) => c.send("t", "m", { turn: "x" })],
  ["send non-boolean background", (c) => c.send("t", "m", { background: "yes" })],
  ["send empty key", (c) => c.send("t", "m", { idempotencyKey: "" })],
  ["send key with a space", (c) => c.send("t", "m", { idempotencyKey: "a b" })],
  ["send key over 255 characters", (c) => c.send("t", "m", { idempotencyKey: "k".repeat(256) })],
  ["send key with non-ASCII", (c) => c.send("t", "m", { idempotencyKey: "clé" })],
  ["edit key with a space", (c) => c.edit("t", "u", "m", { idempotencyKey: "a b" })],
  ["retry key with a newline", (c) => c.retry("t", "r", { idempotencyKey: "a\nb" })],
  ["send bad signal", (c) => c.send("t", "m", { signal: {} })],
  ["edit empty turn", (c) => c.edit("t", "", "m")], ["edit blank message", (c) => c.edit("t", "u", " ")],
  ["edit long message", (c) => c.edit("t", "u", longest + "x")], ["edit after option", (c) => c.edit("t", "u", "m", { after: "r" })],
  ["edit bad model", (c) => c.edit("t", "u", "m", { model: "a\tb" })], ["edit bad preset", (c) => c.edit("t", "u", "m", { preset: { id: 1 } })],
  ["edit ill-formed turn", (c) => c.edit("t", "\udc00", "m")],
  ["retry empty run", (c) => c.retry("t", "")], ["retry number thread", (c) => c.retry(2, "r")],
  ["retry after option", (c) => c.retry("t", "r", { after: null })], ["retry bad preset", (c) => c.retry("t", "r", { preset: { id: "p", version: -1 } })],
  ["retry bad model", (c) => c.retry("t", "r", { model: "" })], ["retry unknown option", (c) => c.retry("t", "r", { x: 1 })]
];
it.each(refusals)("refuses %s before any request", async (_name, run) => {
  const { calls, chat } = fixture();
  expect(chat).toBeTypeOf("object");
  await expect(async () => run(chat)).rejects.toMatchObject({ code: "invalid_request" });
  expect(calls).toHaveLength(0);
});

it("accepts an idempotency key of 255 printable characters", async () => {
  const { calls, chat } = fixture();
  await chat.send("t", "m", { idempotencyKey: "k".repeat(255) });
  expect(headersOf(calls[0]!.init).get("idempotency-key")).toBe("k".repeat(255));
});

it("accepts an explicit undefined preset version as absent", async () => {
  const { calls, chat } = fixture();
  await chat.send("t", "m", { preset: { id: "p", version: undefined } });
  expect(bodyOf(calls[0]!.init)).toEqual({ message: "m", preset: { id: "p" } });
});

it("accepts a message of exactly 32000 characters and a 200-character model", async () => {
  const { calls, chat } = fixture();
  await chat.send("t", longest, { model: "m".repeat(200) });
  expect(calls).toHaveLength(1);
});

it("passes server errors through without retries", async () => {
  const { calls, chat } = fixture(400);
  await expect(chat.send("t", "m")).rejects.toMatchObject({ code: "invalid_request", status: 400, details: { field: "message" } });
  expect(calls).toHaveLength(1);
});
