// What a channel of the shared state takes from what was typed: the words of a text as they read, JSON of the right kind for the rest,
// and a hidden part only where it stood.
import { describe, expect, it } from "vitest";
import { channelValue } from "./channel-value.js";

const ACCESS = { region: "north", key: "[redacted]", links: ["https://gate", "token [redacted]"] };
const read = (reducer: string, current: unknown, entered: string) =>
  channelValue({ name: "access", reducer } as Parameters<typeof channelValue>[0], current, entered);

describe("one channel's typed value", () => {
  it("takes a text as it reads, in quotes or not", () => {
    for (const [typed, value] of [
      ["New title", "New title"],
      ['"New title"', "New title"],
      ["42", "42"],
      ["{ not JSON", "{ not JSON"],
    ])
      expect(read("last", "Old title", typed!)).toEqual({ value, kept: [] });
    expect(read("last", "Old title", "  ")).toEqual({ empty: true });
  });

  it("names the channel and what it takes where the kind is wrong", () => {
    const said = (reducer: string, current: unknown, typed: string) => {
      const answer = read(reducer, current, typed);
      return "problem" in answer ? answer.problem : answer;
    };
    expect(said("append", ["a"], '"Customer called"')).toBe(
      'access takes a list in [ ], for example ["one more"].',
    );
    expect(said("messages", [], '{"role":"user"}')).toBe("access takes a list of messages in [ ].");
    expect(said("sum", 3, '"4"')).toBe("access takes a number.");
    expect(said("merge", {}, "[1]")).toBe(
      'access takes an object in { }, for example {"name": "value"}.',
    );
    expect(said("last", 3, '"4"')).toBe("access needs a number, like the value it had.");
    expect(said("append", ["a"], "Customer called")).toBe(
      "access isn't valid JSON. Check for a missing quote, comma or bracket.",
    );
    // The app's own reducer decides for itself.
    expect(read("custom", ["a"], '"b"')).toEqual({ value: "b", kept: [] });
  });

  it("keeps a hidden part where it stood, and refuses the word anywhere else", () => {
    const south = { ...ACCESS, region: "south" };
    expect(read("last", ACCESS, JSON.stringify(south))).toEqual({
      value: south,
      kept: ["access.key", "access.links.1"],
    });
    expect(read("merge", ACCESS, '{"key":"[redacted]"}')).toEqual({
      value: { key: "[redacted]" },
      kept: ["access.key"],
    });
    // The entry of a list that reads as it was shown is that one, wherever it stands now.
    expect(read("last", ACCESS, '{"links":["token [redacted]"]}')).toEqual({
      value: { links: ["token [redacted]"] },
      kept: ["access.links.0"],
    });
    for (const [reducer, current, typed, place] of [
      ["last", ACCESS, '{"region":"[redacted]"}', "access.region"],
      ["last", ACCESS, '{"key":"my [redacted]"}', "access.key"],
      ["append", ["[redacted]"], '["[redacted]"]', "access.0"],
      ["last", "a title", "a [redacted]", "access"],
    ] as const)
      expect(read(reducer, current, typed)).toEqual({
        problem: `${place} holds [redacted], which stands for a hidden value. Type the value to use, or take it out.`,
      });
    expect(read("last", ACCESS, '{"[redacted]":1}')).toEqual({
      problem:
        "access has a name that holds [redacted], which stands for a hidden value. Type the name to use, or take it out.",
    });
    expect(read("last", "[redacted]", "[redacted]")).toEqual({
      value: "[redacted]",
      kept: ["access"],
    });
  });

  it("keeps a hidden part of a list with its own entry, or asks for the value", () => {
    const [mail, pay] = [
      { name: "mail", key: "[redacted]" },
      { name: "pay", key: "[redacted]" },
    ];
    const typed = (...list: unknown[]) => read("last", [mail, pay], JSON.stringify(list));
    expect(typed(pay, mail)).toEqual({
      value: [pay, mail],
      kept: ["access.0.key", "access.1.key"],
    });
    const unclear =
      "holds [redacted], and it is not clear which value it stands for. Type the value to use.";
    expect(typed(pay)).toEqual({ problem: `access.0.key ${unclear}` });
    expect(typed({ ...mail, name: "pay" }, pay)).toEqual({ problem: `access.0.key ${unclear}` });
    expect(typed(mail, { ...pay, name: "sms" })).toEqual({ problem: `access.0.key ${unclear}` });
    expect(typed(mail, pay, { ...pay, name: "sms" })).toEqual({
      problem: `access.2.key ${unclear}`,
    });
    // A message that comes back as it was is the one with its id; one that was changed around the word is not.
    const said = [{ id: "1", content: "use [redacted]" }];
    expect(read("messages", said, JSON.stringify(said))).toEqual({
      value: said,
      kept: ["access.0.content"],
    });
    expect(read("messages", said, '[{"id":"1","content":"never [redacted]"}]')).toEqual({
      problem: `access.0.content ${unclear}`,
    });
  });
});
