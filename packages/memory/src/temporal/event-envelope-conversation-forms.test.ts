import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "../stores/memory.js";
import { ingestMemoryDocument } from "../ingest/pipeline.js";
import { readBitemporalEnvelope } from "./envelope.js";
import { proposeEventTimeEnvelope } from "./event-envelope.js";

// 2023-06-09 is a Friday. Weeks run Monday..Sunday. Synthetic phrases only.
const ANCHOR = "1:56 pm on 9 June, 2023";
const day = (text: string) => proposeEventTimeEnvelope(text, ANCHOR)?.validFrom?.slice(0, 10);

const DAY_FORMS: ReadonlyArray<readonly [string, string]> = [
  ["I went hiking yesterday.", "2023-06-08"],
  ["I am at the market today.", "2023-06-09"],
  ["We have a concert tonight.", "2023-06-09"],
  ["I ran five miles this morning.", "2023-06-09"],
  ["I painted this afternoon.", "2023-06-09"],
  ["We cooked this evening.", "2023-06-09"],
  ["I called her earlier today.", "2023-06-09"],
  ["I slept badly last night.", "2023-06-08"],
  ["I started the course three days ago.", "2023-06-06"],
  ["I started the course 5 days ago.", "2023-06-04"],
  ["I adopted the cat two weeks ago.", "2023-05-26"],
  ["I saw the play last Saturday.", "2023-06-03"],
  ["I saw the play last Friday.", "2023-06-02"],
  ["I saw the play last Sunday.", "2023-06-04"],
  ["I saw the play last Monday.", "2023-06-05"],
  ["I saw the play this past Tuesday.", "2023-06-06"],
  ["I saw the play this Monday.", "2023-06-05"],
  ["I saw the play this Friday.", "2023-06-09"],
  ["I saw the play LAST SATURDAY.", "2023-06-03"]
];
const NOT_PROPOSED = [
  // vague
  "I met her a few days ago.", "I met her the other day.", "I met her recently.", "I met her a couple of days ago.",
  "I met her on Saturday.", "I met her some time ago.", "I met her lately.", "I met her earlier.",
  // windows (a validTo would read as "stopped holding")
  "We travelled last week.", "We travel this week.", "We stayed in over the weekend.", "We hiked last weekend.",
  "We will hike this weekend.", "We moved this month.", "We moved this year.",
  // future
  "We leave next Friday.", "We leave this Sunday.", "We leave tomorrow.", "We leave next Monday.",
  // ambiguity and modifiers
  "I left the day before yesterday.", "I left yesterday and again last Saturday.", "I have been here since last Friday.",
  "Until last Friday I was away.", "Today's news was long.", "Tonight's game was long.",
  "I will know by today.", "I left last Saturday and came back this morning."
];

describe("conversation day forms", () => {
  for (const [text, expected] of DAY_FORMS) {
    it(`proposes ${expected} for "${text}"`, () => {
      expect(day(text)).toBe(expected);
    });
  }
  for (const text of NOT_PROPOSED) {
    it(`proposes nothing for "${text}"`, () => {
      expect(proposeEventTimeEnvelope(text, ANCHOR)).toBeUndefined();
    });
  }

  it("a fact restating the turn's phrase gets the same stamp as the turn", () => {
    const turn = proposeEventTimeEnvelope("I went to the support group last Saturday, it was great.", ANCHOR);
    const fact = proposeEventTimeEnvelope("Caroline went to the support group last Saturday.", ANCHOR);
    expect(turn?.validFrom).toBe("2023-06-03T00:00:00.000Z");
    expect(fact).toEqual(turn);
  });

  it("every other stamp form keeps its own written day", () => {
    expect(proposeEventTimeEnvelope("I saw the play last Saturday.", "2023-06-09T23:30:00-05:00")?.validFrom).toBe("2023-06-03T00:00:00.000Z");
    expect(proposeEventTimeEnvelope("I saw the play last Saturday.", "2023/06/09 (Fri) 10:00")?.validFrom).toBe("2023-06-03T00:00:00.000Z");
  });

  it("document ingest stamps a weekday form by default, and not with autoEventTime false", async () => {
    for (const [extra, expected] of [[{}, "2023-06-03T00:00:00.000Z"], [{ autoEventTime: false }, undefined]] as const) {
      const store = new InMemoryMemoryStore();
      await ingestMemoryDocument({
        id: "doc-weekday", text: "We saw the play last Saturday.", format: "prose", recordedAt: ANCHOR,
        binding: { scope: "workspace", workspaceId: "weekday-workspace" },
        provenance: { sourceUri: "synthetic://weekday", channel: "paste", actor: "synthetic-author" }
      } as never, { store, ...extra });
      const [record] = await store.list("workspace");
      expect(readBitemporalEnvelope(record!.metadata)?.validFrom).toBe(expected);
    }
  });
});
