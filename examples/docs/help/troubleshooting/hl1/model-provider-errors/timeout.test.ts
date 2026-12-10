// The deadline fix: `timeoutMs` is the idle limit of each call. Against a server that never answers, the run
// rejects with a TimeoutError once the limit passes; with a reply in time, the run answers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./timeout.ts";
import { silentServer } from "./vendor-errors.ts";

test("a server that never answers fails the run at the deadline, not before", async () => {
  const server = await silentServer();
  const started = Date.now();
  try {
    await assert.rejects(main(server.baseUrl, 300), { name: "TimeoutError" });
  } finally {
    await server.close();
  }
  const waited = Date.now() - started;
  assert.ok(waited >= 250 && waited < 5_000, `waited ${waited} ms for a 300 ms deadline`);
});

test("the provider keeps the agent's model id, so the agent is unchanged", async () => {
  const answer = "Lisbon is the capital of Portugal.";
  const { result, requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { text: answer }, { model: "gpt-4o-mini" })] },
    () => main()
  );
  assert.equal(result, answer);
  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses");
});
