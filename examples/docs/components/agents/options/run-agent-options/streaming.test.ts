// `streaming`: "auto" streams and feeds onModelStreamEvent; "off" sends a plain request and feeds nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./streaming.ts";

test("the default streams and the callback sees the text; streaming: \"off\" asks for a plain JSON reply", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("It has shipped.", "01"), answer("It has shipped.", "02")] }, main);

  assert.deepEqual(requests.map((r) => r.body.stream), [true, undefined]);
  assert.deepEqual(result.deltasWhenStreamed.join(""), "It has shipped.");
  assert.deepEqual(result.deltasWhenOff, []);
  assert.equal(result.plain.content, "It has shipped.", "the answer is the same either way");
});
