// name and description: the wire carries both (a dotted name renamed for the vendor and mapped back),
// an app and a bare registry both refuse a second, different tool of the same name.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./name-and-description.ts";

const MODEL = "openai:gpt-4o-mini";

test("the vendor sees notes_search with the description; the call runs notes.search", async () => {
  const { result, requests } = await withReplay(
    {
      exchanges: [
        replyExchange(MODEL, {
          id: "01",
          toolCalls: [{ id: "call_01", name: "notes_search", arguments: { query: "Q3" } }]
        }),
        replyExchange(MODEL, { id: "02", text: "Q3 planning and Q3 retro." })
      ]
    },
    main
  );
  const sent = requests[0]!.body.tools as { name: string; description: string }[];

  assert.deepEqual(sent.map((t) => [t.name, t.description]), [
    ["notes_search", "Search the team's notes by keyword. Returns matching note titles."]
  ]);
  assert.equal(result.result.toolResults[0]!.name, "notes.search");
  assert.deepEqual(result.result.toolResults[0]!.content, { query: "Q3", titles: ["Q3 planning", "Q3 retro"] });
  assert.match(result.duplicate, /^Tool already registered: notes\.search/);
  assert.equal(result.registryDuplicate, "Tool already registered: notes.search");
  assert.equal(requests.length, 2, "the clashing app fails before any model call");
});
