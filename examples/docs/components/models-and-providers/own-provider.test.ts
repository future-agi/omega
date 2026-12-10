// The custom provider runs against a stand-in service on loopback. The runtime calls generate() once
// (the provider has no stream()), sends it the system and user messages, and sums its usage.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { modelRequest } from "./model-request.ts";
import { inHouseModel, main } from "./own-provider.ts";

test("generate() receives the transcript; its content and usage become the run's", async (t) => {
  t.mock.method(console, "log", () => {});
  const prompts: string[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      prompts.push(JSON.parse(raw).prompt);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "Lisbon is the capital of Portugal.", tokensIn: 21, tokensOut: 8 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const result = await main(baseUrl);
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.deepEqual(result.usage, { inputTokens: 21, outputTokens: 8, totalTokens: 29 });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /^system: Answer in one sentence\./);
  assert.match(prompts[0]!, /user: What is the capital of Portugal\?$/);

  status = 503;
  await assert.rejects(main(baseUrl), { message: "in-house model failed: 503" });
});

test("generate() can be called directly with a ModelRequest", async (t) => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ text: "Lisbon.", tokensIn: 5, tokensOut: 1 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const response = await inHouseModel(`http://127.0.0.1:${(server.address() as AddressInfo).port}`).generate(modelRequest());
  assert.equal(response.content, "Lisbon.");
});
