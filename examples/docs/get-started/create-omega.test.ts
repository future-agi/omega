// createOmega + app.run + app.session: two runs of one registered agent. The session run carries the
// session's id and user, and it does not replay the earlier turn by itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./create-omega.ts";

const id = MODELS.openai;
const LISBON = "In Lisbon today it is sunny and 24 degrees.";
const OSLO = "In Oslo there is light rain and 9 degrees.";

test("app.run and a session run the same registered agent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(id, { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] }, { tools: ["get_weather"] }),
    replyExchange(id, { id: "02", text: LISBON }),
    replyExchange(id, { id: "03", toolCalls: [{ id: "call_03", name: "get_weather", arguments: { city: "Oslo" } }] }, { userIncludes: ["And in Oslo?"] }),
    replyExchange(id, { id: "04", text: OSLO }, { toolResultIncludes: ["light rain, 9 degrees"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(result.once.content, LISBON);
  assert.equal(result.inChat.content, OSLO);
  assert.equal(result.inChat.sessionId, result.sessionId);
  assert.notEqual(result.once.sessionId, result.sessionId);
  // The session's first call shows only its own question: nothing from the app.run turn.
  assert.deepEqual(requests[2]!.view.messages.map((m) => m.text), ["And in Oslo?"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`app.run: ${LISBON}`, `session kept its id: ${OSLO}`]);
});
