// The keyless test `omega hub check` runs: the page is served, each question reaches the right tool,
// and bad requests get a clear status.
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { messageToText } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { demo, exitCodeFor } from "./main.ts";
import { createCafeServer } from "./server.ts";

test("the page answers opening hours and the menu, with no key", async () => {
  const { title, answers } = await demo();
  assert.equal(title, "Café chat");
  assert.deepEqual(answers.map((answer) => answer.tools), [["opening_hours"], ["menu"]]);
  assert.equal(answers[0]?.reply, "On saturday we are open 9:00-15:00.");
  assert.match(answers[1]?.reply ?? "", /flat white \(3\.20 EUR\)/);
});

test("Sunday is closed, and bad requests are refused", async () => {
  const server = createCafeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const post = (body: string) => fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body });
    assert.equal(((await (await post(JSON.stringify({ message: "Are you open on Sunday?" }))).json()) as { reply: string }).reply, "We are closed on sunday.");
    assert.equal((await post("not json")).status, 400);
    assert.equal((await fetch(`${base}/nowhere`)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// A live model that fails (a vendor's 429, a refused tool call) comes back from POST /chat as a 502 with
// { error }. The run used to crash on `tools.join` with a TypeError that hid the vendor's message.
test("a failed model turn comes back as its error, and the run exits non-zero", async () => {
  const failing = () => scriptedModel({ id: "failing-cafe", turns: [() => { throw new Error("vendor said 429: slow down"); }] });
  const { answers } = await demo(["When are you open on Saturday?"], failing as never);
  assert.equal(answers[0]?.status, 502);
  assert.match(answers[0]?.error ?? "", /vendor said 429: slow down/);
  assert.equal(exitCodeFor(answers), 1);
  assert.equal(exitCodeFor((await demo()).answers), 0);
});

/** POST a body one byte at a time, so each character of more than one byte arrives in pieces. */
function postInBytes(url: string, body: unknown, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const sending = request(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
      let text = "";
      response.setEncoding("utf8").on("data", (piece) => (text += piece)).on("end", () => resolve({ status: response.statusCode ?? 0, text }));
    }).on("error", reject);
    for (const byte of Buffer.from(JSON.stringify(body))) sending.write(Buffer.of(byte));
    sending.end();
  });
}

test("a question that arrives in pieces keeps every character", async () => {
  const echo = () => scriptedModel({ id: "echo-cafe", turns: [({ messages }) => ({ content: messageToText(messages.at(-1)) })] });
  const server = createCafeServer(echo as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const message = "Café, 咖啡, कॉफ़ी ☕️?";
    const { status, text } = await postInBytes(`http://127.0.0.1:${(server.address() as AddressInfo).port}/chat`, { message });
    assert.equal(status, 200);
    assert.equal((JSON.parse(text) as { reply: string }).reply, message);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
