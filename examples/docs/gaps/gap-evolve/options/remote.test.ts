// Options of the fleet clients: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./remote.ts";

export const EXPECTED = [
  "http://plane.local/capability-plane/publish auth=Bearer placeholder-token",
  'publish resolved: {"id":"json-repair"}',
  "with the token recalls: json-repair",
  "no token publish resolved: undefined",
  "no token recalls: 0 capabilities",
  "wrong baseUrl recalls: 0 capabilities",
];

test("the token is sent and checked; publish resolves the stored id; a client without it, or with a wrong baseUrl, reads empty answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result, EXPECTED);
});
