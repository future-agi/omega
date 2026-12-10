// runJson checks the reply, gives a reply that is not JSON or breaks the schema a repair turn that
// quotes the error, and throws when the last reply still fails. The page's fix allows a second repair
// turn; a failure that is not about the reply is thrown as it is.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { atlasApp, main } from "./typed-reply.ts";

const reply = (text: string, id: string) => replyExchange(MODELS.openai, { text, id });
const LISBON = '{"country":"Portugal","capital":"Lisbon"}';
const PORTUGAL = '{"country":"Portugal"}';

test("a reply missing a required key gets a repair turn that sends the error back", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply(PORTUGAL, "01"), reply(LISBON, "02")] }, () => atlasApp().runJson("Portugal?"));
  assert.deepEqual(result.value, { country: "Portugal", capital: "Lisbon" });
  assert.equal(result.repairs, 1);
  assert.match(
    JSON.stringify(requests[1]!.body),
    /Your last reply was rejected: Structured output failed validation: \$\.capital is required/
  );
});

test("the schema reaches the model in its instructions, and as OpenAI's text.format", async () => {
  const { requests } = await withReplay({ exchanges: [reply(LISBON, "01")] }, () => atlasApp().runJson("Portugal?"));
  const body = requests[0]!.body as Record<string, unknown>;
  assert.equal((body.text as { format: { type: string; strict: boolean } }).format.type, "json_schema");
  assert.equal((body.text as { format: { strict: boolean } }).format.strict, true);
  assert.match(String(body.instructions), /Return only valid JSON matching this JSON Schema\./);
  assert.match(String(body.instructions), /"additionalProperties":false/);
  assert.match(String(body.instructions), /"required":\["country","capital"\]/);
});

test("the fix: maxRepairs: 2 lets a third reply in, after two bad ones", async () => {
  const exchanges = [reply("Lisbon is the capital of Portugal.", "01"), reply(PORTUGAL, "02"), reply(LISBON, "03")];
  const { result, requests } = await withReplay({ exchanges }, () => main());
  assert.deepEqual(result, { country: "Portugal", capital: "Lisbon" });
  assert.match(JSON.stringify(requests[1]!.body), /Structured output expected JSON, but parsing failed: /);
  assert.match(JSON.stringify(requests[2]!.body), /Structured output failed validation: \$\.capital is required/);
});

test("when the repaired reply is bad too, each kind of problem throws: wrong type, extra key, not JSON", async () => {
  const cases: [string, RegExp][] = [
    ['{"country":"Portugal","capital":42}', /^Structured output failed validation: \$\.capital must be string, received number$/],
    ['{"country":"Portugal","capital":"Lisbon","city":"Lisbon"}', /^Structured output failed validation: \$\.city is not allowed$/],
    ["Lisbon.", /^Structured output expected JSON, but parsing failed: /]
  ];
  for (const [text, message] of cases) {
    await assert.rejects(withReplay({ exchanges: [reply(text, "01"), reply(text, "02")] }, () => atlasApp().runJson("Portugal?")), { message });
  }
});

test("a third bad reply throws under the fix, and a vendor error gets no repair turn", async () => {
  await assert.rejects(
    withReplay({ exchanges: ["01", "02", "03"].map((id) => reply(PORTUGAL, id)) }, () => main()),
    { name: "OmegaStructuredOutputError", message: "Structured output failed validation: $.capital is required" }
  );
  const refused = {
    request: { method: "POST", url: "https://api.openai.com/v1/responses" },
    response: { status: 500, json: { error: { message: "The server had an error." } } }
  };
  const replay = await withReplay({ exchanges: [refused] }, () => main().catch((error: Error) => error.message));
  assert.match(String(replay.result), /^Model provider openai:gpt-4o-mini failed: 500 /);
  assert.equal(replay.requests.length, 1);
});
