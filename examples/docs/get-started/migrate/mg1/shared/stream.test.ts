// Both model calls stream; the callback writes the tool call, then the answer piece by piece, and the
// run still resolves with the whole answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { STREAM, WEATHER_ANSWER } from "./replies.ts";
import { main } from "./stream.ts";

test("the answer arrives in pieces after the tool call, and the result holds all of it", async () => {
  const pieces: string[] = [];
  const { result, requests } = await withReplay({ exchanges: STREAM }, () => main((text) => pieces.push(text)));
  assert.deepEqual(pieces, ["[calling get_weather]\n", "It's sunny in San Francisco", " right now.", "\n"]);
  assert.equal(result.content, WEATHER_ANSWER);
  assert.deepEqual(requests.map((request) => request.body.stream), [true, true]);
});
