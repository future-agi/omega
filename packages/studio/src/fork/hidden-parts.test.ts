// Which hidden value a "[redacted]" stands for that is sent back: the entry it was shown in, never another one's, or a refusal. Two
// thousand random changes of a list of keys leave each secret beside what it was shown with, or are refused.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hiddenParts, hiddenProblem } from "./hidden-parts.js";
import { hidesAny, valuesWithKeptHidden, withKeptHidden } from "./kept-hidden.js";

const WORD = "[redacted]";
const mask = (text: string) => text.replaceAll(/value-of-\w+/gu, WORD);
const cred = (name: string, more: object = {}) => ({ name, key: `value-of-${name}`, ...more });
const seen = (value: unknown) => JSON.parse(mask(JSON.stringify(value)));
/** What is stored of `sent` over `held`, or the words of the refusal. */
const stored = (sent: unknown, held: unknown): unknown => {
  try {
    return withKeptHidden("creds", sent as never, held as never, mask as never);
  } catch (error) {
    return (error as Error).message;
  }
};
const unclear = (place: string) =>
  `creds.${place} holds [redacted], and it is not clear which value it stands for. Type the value to use.`;
const typed = (place: string) =>
  `creds.${place} holds [redacted], which stands for a hidden value. Type the value to use, or take it out.`;

const [a, b, c] = [cred("a"), cred("b"), cred("c")];

describe("a hidden value in a list", () => {
  it("goes with the entry that it was shown in", () => {
    const [A, B, C] = seen([a, b, c]);
    expect(stored([C, B, A], [a, b, c])).toEqual([c, b, a]);
    const fresh = { name: "new", key: "typed" };
    expect(stored([fresh, A, B], [a, b])).toEqual([fresh, a, b]);
    expect(stored([A, fresh, B], [a, b])).toEqual([a, fresh, b]);
    expect(stored(["a text", `token ${WORD}`], ["token value-of-a", "x"])).toEqual([
      "a text",
      "token value-of-a",
    ]);
  });

  it("is never another entry's: the list is refused when one is changed, missing or there twice", () => {
    // Without a name, a changed entry can read exactly like another one: the first switch turned on, a region set to another's.
    const switches = [
      { enabled: false, key: "value-of-one" },
      { enabled: true, key: "value-of-two" },
    ];
    const [off, on] = seen(switches);
    expect(stored([on, on], switches)).toBe(unclear("0.key"));
    expect(stored([off, off], switches)).toBe(unclear("0.key"));
    expect(stored([on], switches)).toBe(unclear("0.key"));
    // Taken out, and another one copied there and renamed: equally near to both.
    const held = [cred("a", { type: "service" }), cred("b", { type: "service" })];
    const [A, B] = seen(held);
    expect(stored([A, { ...A, name: "a2" }], held)).toBe(unclear("0.key"));
    expect(stored([{ ...A, name: "a2" }, B], held)).toBe(unclear("0.key"));
    expect(stored([A], held)).toBe(unclear("0.key"));
    expect(stored([A, B, B], held)).toBe(unclear("0.key"));
    // What holds nothing hidden can change as it likes, and with every value typed there is nothing to ask.
    expect(stored([B, { name: "open" }, A], [...held, { name: "plain" }])).toEqual([
      held[1],
      { name: "open" },
      held[0],
    ]);
    expect(stored([{ ...A, name: "a2", key: "typed" }], held)).toEqual([
      { ...A, name: "a2", key: "typed" },
    ]);
  });

  it("is refused where it is not clear whose it is", () => {
    const [A, B] = seen([a, b]);
    // Taken out and changed in one go, both changed, a name that is not there, the look of another at this place.
    expect(stored([{ ...B, name: "b2" }], [a, b])).toBe(unclear("0.key"));
    expect(
      stored(
        [
          { ...A, name: "x" },
          { ...B, name: "y" },
        ],
        [a, b],
      ),
    ).toBe(unclear("0.key"));
    expect(stored([{ name: "new", key: WORD }, B], [a, b])).toBe(unclear("0.key"));
    expect(stored([A, B, { name: "new", key: WORD }], [a, b])).toBe(unclear("2.key"));
    const far = [cred("a", { port: 1, host: "x" }), cred("b", { port: 2, host: "y" })];
    const [X, Y] = seen(far);
    expect(stored([{ ...X, port: 3 }, Y], far)).toBe(unclear("0.key"));
    expect(stored([{ ...X, name: "b", port: 2 }, Y], far)).toBe(unclear("0.key"));
    // Two that read the same: as long as nothing moved they stand, then nobody can say which one went.
    const two = [
      { name: "a", key: "value-of-one" },
      { name: "a", key: "value-of-two" },
    ];
    expect(stored(seen(two), two)).toEqual(two);
    expect(stored(seen(two).slice(1), two)).toBe(unclear("0.key"));
    expect(stored([...seen(two), "x"], two)).toBe(unclear("0.key"));
  });

  it("is found in lists in lists, and under the names of an object", () => {
    const held = { east: [[a, b], [c]], west: { main: a, spare: b } };
    const shown = seen(held);
    expect(stored({ ...shown, east: [[shown.east[0][1]], shown.east[1]] }, held)).toBe(
      unclear("east.0.0.key"),
    );
    expect(stored({ ...shown, east: [...shown.east].reverse() }, held)).toEqual({
      ...held,
      east: [[c], [a, b]],
    });
    expect(stored({ west: { main: { ...shown.west.main, name: "a2" } } }, held)).toEqual({
      west: { main: { ...a, name: "a2" } },
    });
    // The two have changed places: the name says one thing, what stands there the other.
    expect(stored({ west: { main: shown.west.spare, spare: shown.west.main } }, held)).toBe(
      unclear("west.main.key"),
    );
    expect(stored({ west: { third: shown.west.main } }, held)).toBe(typed("west.third.key"));
  });

  it("is no name and no part of another text", () => {
    expect(stored({ [WORD]: 1 }, { region: "north", key: "value-of-a" })).toBe(
      "creds has a name that holds [redacted], which stands for a hidden value. Type the name to use, or take it out.",
    );
    expect(stored({ key: `my ${WORD}` }, { key: "value-of-a" })).toBe(typed("key"));
    expect(stored(WORD, undefined)).toBe(
      "creds holds [redacted], which stands for a hidden value. Type the value to use, or take it out.",
    );
    // A name that was hidden stays with all that stands under it, as it was shown.
    const held = { "value-of-a": 1, more: { "value-of-b": 2 }, plain: 3 };
    expect(stored({ ...seen(held), plain: 4 }, held)).toContain("has a name that holds");
    expect(stored({ more: seen(held).more, plain: 4 }, held)).toEqual({
      more: held.more,
      plain: 4,
    });
  });

  it("of a list of messages follows the same rule, with ids and without", () => {
    const held = [
      { id: "1", content: "use value-of-a" },
      { id: "2", content: "no" },
    ];
    const [first, second] = seen(held);
    expect(stored([first, { ...second, content: "yes" }], held)).toEqual([
      held[0],
      { ...held[1], content: "yes" },
    ]);
    expect(stored([{ ...first, content: `never ${WORD}` }], held)).toBe(unclear("0.content"));
    // Without an id the first one, given the other's role, reads like the other one.
    const said = [
      { role: "user", content: "use value-of-a" },
      { role: "assistant", content: "use value-of-b" },
    ];
    const [user, assistant] = seen(said);
    expect(stored([{ ...user, role: "assistant" }], said)).toBe(unclear("0.content"));
    expect(stored([user, assistant], said)).toEqual(said);
  });

  it("stays while something beside its list is changed", () => {
    const held = { creds: [a, b], region: "north", deeper: { list: [c] } };
    const shown = seen(held);
    expect(
      stored({ ...shown, region: "south", deeper: { ...shown.deeper, port: 1 } }, held),
    ).toEqual({
      creds: [a, b],
      region: "south",
      deeper: { list: [c], port: 1 },
    });
  });

  it("is a text like any other where nothing is hidden, and is kept for each value by its name", () => {
    expect(hidesAny({ note: WORD }, mask as never)).toBe(false);
    expect(hidesAny({ note: "value-of-a" }, mask as never)).toBe(true);
    const held = { creds: [a, b], "value-of-c": 1 };
    const [A, B] = seen([a, b]);
    expect(valuesWithKeptHidden({ creds: [B, A], [WORD]: 1 }, held, mask as never)).toEqual({
      creds: [b, a],
    });
    expect(() => valuesWithKeptHidden({ [WORD]: 2 }, held, mask as never)).toThrow(
      "values has a name that holds [redacted]",
    );
    expect(() => valuesWithKeptHidden({ creds: [B] }, undefined, mask as never)).toThrow(
      typed("0.key"),
    );
  });

  it("never becomes another entry's, over many random changes", () => {
    let seed = 41;
    const pick = (below: number) =>
      (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) % below;
    const names = ["mail", "pay", "map", "sms", "log"];
    const regions = ["north", "south"];
    let refused = 0;
    for (let round = 0; round < 2_000; round += 1) {
      const first = pick(names.length);
      const held = Array.from({ length: 1 + pick(4) }, (_, index) => ({
        name: names[(first + index) % names.length]!,
        region: regions[pick(2)]!,
        key: `value-of-${round}x${index}`,
        ...(pick(3) === 0 ? { notes: [`see value-of-n${round}x${index}`] } : {}),
      }));
      // What the person has in hand.
      let hand = held.map((own) => seen(own) as object);
      const changes = 1 + pick(3);
      for (let change = 0; change < changes; change += 1) {
        const at = pick(hand.length + 1);
        const how = pick(6);
        const one = hand[at];
        if (how === 0) hand = hand.filter((_, index) => index !== at);
        else if (how === 1) hand = [...hand].reverse();
        else if (how === 2) {
          const typedIn = { name: names[pick(names.length)]!, key: `typed-${round}` };
          hand = [...hand.slice(0, at), typedIn, ...hand.slice(at)];
        } else if (one === undefined) continue;
        else if (how === 5) hand = [...hand, one];
        else {
          const edit =
            how === 3 ? { region: regions[pick(2)]! } : { name: names[pick(names.length)]! };
          hand = hand.with(at, { ...one.now, ...edit });
        }
      }
      const answer = stored(hand, held);
      if (typeof answer === "string") {
        refused += 1;
        expect(answer).toMatch(/not clear which value it stands for/u);
      } else {
        // It reads as the person left it, and each secret is there once, or with its whole list gone, beside all that stood beside it.
        const withSecret = (list: readonly object[]) =>
          list.map((entry) => JSON.stringify(entry)).filter((text) => text.includes("value-of-"));
        expect(seen(answer), JSON.stringify({ held, hand })).toEqual(hand);
        const left = withSecret(answer as object[]).sort();
        expect(left).toEqual(left.length === 0 ? [] : withSecret(held).sort());
      }
    }
    expect(refused).toBeLessThan(1_800);
  });

  it("is decided by the same file on the page", () => {
    const here = readFileSync(new URL("./hidden-parts.ts", import.meta.url), "utf8");
    const page = "../../../studio-ui/src/run-options/hidden-parts.ts";
    expect(readFileSync(new URL(page, import.meta.url), "utf8")).toBe(here);
    const { lost } = hiddenParts([WORD], undefined);
    expect(hiddenProblem("creds", lost[0]!)).toBe(typed("0"));
  });
});
