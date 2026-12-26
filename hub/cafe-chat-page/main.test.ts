// The keyless test `omega hub check` runs: the page is served, each question reaches the right tool,
// and bad requests get a clear status.
import assert from "node:assert/strict";
import { connect, type AddressInfo } from "node:net";
import { test } from "node:test";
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

/** Sends `bytes` as they stand; gives what came back. With `leave`, the client goes away after them. */
function exchange(port: number, bytes: string, leave = false): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes, () => leave && setTimeout(() => socket.resetAndDestroy(), 50)));
    let text = "";
    socket.on("data", (chunk) => (text += chunk));
    socket.on("error", () => undefined);
    socket.on("close", () => setTimeout(() => resolve(text), 50));
  });
}

test("a client that goes away in the middle cost the server nothing", async () => {
  const server = createCafeServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await exchange(port, `POST /chat HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\n{"half`, true);
    assert.match(await exchange(port, "GET /nowhere HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 404 /);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
