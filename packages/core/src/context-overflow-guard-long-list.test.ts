import { describe, expect, it } from "vitest";

import { DROPPED_DIGEST_METADATA_KEY } from "./context-dropped-digest.js";
import { ContextOverflowGuard } from "./context-overflow-guard.js";
import type { Message } from "./types.js";

/**
 * One letter to each of 200 customers, five in a turn, on a model that reads 48,000 tokens. The run outgrows the window
 * several times, and each cut takes the oldest letters out of the request. From then on the list of the dropped actions
 * is all the model knows of them: a customer it cannot see there gets a second letter.
 *
 * The first cut was right. From the second on the list had its header and no action at all.
 */
const CUSTOMERS = Array.from(
  { length: 200 },
  (_, index) => `Customer ${String(index + 1).padStart(3, "0")}`,
);
const GROUP = 5;
const LETTER = "Please pay the open amount of your invoice. ".repeat(35);

interface Cut {
  /** The customers whose letters are no longer in the request, oldest first. */
  readonly gone: readonly string[];
  /** The list that stands in their place, line by line. */
  readonly list: readonly string[];
}

/** Sends every request of the run through one guard, and returns the request after each cut. */
function cutsOfTheRun(): readonly Cut[] {
  const guard = new ContextOverflowGuard();
  const transcript: Message[] = [
    { role: "system", content: "Do the task with your tools." },
    { role: "user", content: "Send one letter to each of the 200 customers." },
  ];
  const start = transcript.length;
  const cuts: Cut[] = [];
  for (let from = 0; from <= CUSTOMERS.length; from += GROUP) {
    const { messages } = guard.fit({
      providerId: "route",
      limits: { contextTokens: { value: 48_000, source: "catalog" } },
      messages: [...transcript],
      tools: [],
      run: { transcript, start },
    });
    const seen = new Set(
      messages.flatMap((message) =>
        (message.toolCalls ?? []).map((call) => String(call.arguments["name"])),
      ),
    );
    const gone = CUSTOMERS.slice(0, from).filter((name) => !seen.has(name));
    if (gone.length > (cuts.at(-1)?.gone.length ?? 0)) {
      const digest = messages.find(
        (message) => message.metadata?.[DROPPED_DIGEST_METADATA_KEY] === true,
      );
      cuts.push({ gone, list: String(digest?.content ?? "").split("\n") });
    }
    const group = CUSTOMERS.slice(from, from + GROUP);
    transcript.push({
      role: "assistant",
      content: "",
      toolCalls: group.map((name) => ({
        id: `letter-${name}`,
        name: "send_letter",
        arguments: { name, text: LETTER },
      })),
    });
    for (const name of group)
      transcript.push({
        role: "tool",
        name: "send_letter",
        toolCallId: `letter-${name}`,
        content: "Sent.",
      });
  }
  return cuts;
}

const listed = ({ list }: Cut): readonly string[] =>
  CUSTOMERS.filter((name) => list.some((line) => line.includes(name)));
/** "(35 other actions not listed)", in whatever words the list counts what it leaves out. */
const counted = ({ list }: Cut): number =>
  list.reduce(
    (sum, line) => sum + Number(/\((\d+) [^)]*actions? [^)]*\)/u.exec(line)?.[1] ?? 0),
    0,
  );

describe("the list of dropped actions in a run that is cut again and again", () => {
  const cuts = cutsOfTheRun();

  it("is cut at least three times", () => {
    expect(cuts.length).toBeGreaterThanOrEqual(3);
  });

  it("names actions after every cut, not only after the first", () => {
    expect(cuts.map((cut) => listed(cut).length > 0)).toEqual(cuts.map(() => true));
  });

  it("names the letter that was dropped last, after every cut", () => {
    for (const cut of cuts) expect(listed(cut)).toContain(cut.gone.at(-1));
  });

  it("names nobody whose letter is still in the request, and nobody twice", () => {
    for (const cut of cuts) {
      expect(cut.gone).toEqual(expect.arrayContaining([...listed(cut)]));
      for (const name of listed(cut))
        expect(cut.list.filter((line) => line.includes(name))).toHaveLength(1);
    }
  });

  it("accounts for every dropped letter: named, or counted among those not listed", () => {
    expect(cuts.map((cut) => listed(cut).length + counted(cut))).toEqual(
      cuts.map((cut) => cut.gone.length),
    );
  });
});
