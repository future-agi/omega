import { describe, expect, it } from "vitest";
import { TOOL_ARGUMENT_REPAIR_MAX_CHARS, repairToolArgumentsText } from "./text-tool-call.js";

describe("repairToolArgumentsText", () => {
  it("repairs faults with one reading", () => {
    expect(repairToolArgumentsText('{"a":[1,2,],"b":"x",}')).toEqual({ a: [1, 2], b: "x" });
    expect(repairToolArgumentsText('{“a”: “it\'s \\"so\\"”}')).toEqual({ a: 'it\'s "so"' });
    expect(repairToolArgumentsText('{"a":"one\ntwo\tthree"}')).toEqual({ a: "one\ntwo\tthree" });
    expect(repairToolArgumentsText('{"a":"\\d+\\.\\(x\\)"}')).toEqual({ a: "\\d+\\.\\(x\\)" });
    expect(repairToolArgumentsText('```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("leaves commas, brackets and typographic quotes inside a string alone", () => {
    expect(repairToolArgumentsText('{"a":"x,} y,] “z”",}')).toEqual({ a: "x,} y,] “z”" });
  });

  it("refuses text that was cut off or has more than one reading", () => {
    for (const text of [
      '{"command":"rm -rf /tmp/x',
      '{"a":"b"',
      '{"a":[1,2}',
      "{'a':'b'}",
      '{"a":"\\$HOME"}',
      '{"a":"it\\\'s"}',
      '{"a":"\\u12"}',
      '{“a”: “b"c”}',
      "[1,]",
      '"text",',
      "",
      '{"a":1} {"b":2}',
    ]) {
      expect(repairToolArgumentsText(text), text).toBeUndefined();
    }
  });

  it("refuses a string that mixes a stray backslash with the escape of a control character", () => {
    const refused = [
      String.raw`{"command":"grep -P '\bfoo\d+' a.txt"}`,
      String.raw`{"path":"C:\new\docs"}`,
      ...["b", "f", "n", "r", "t"].flatMap((letter) => [
        `{"path":"C:\\${letter}ew\\docs"}`,
        `{"path":"C:\\docs\\${letter}ew"}`,
      ]),
    ];
    for (const text of refused) expect(repairToolArgumentsText(text), text).toBeUndefined();
  });

  it("still repairs a stray backslash beside a real line break, a quote or another string", () => {
    expect(repairToolArgumentsText('{"a":"one\ntwo \\d"}')).toEqual({ a: "one\ntwo \\d" });
    expect(repairToolArgumentsText(String.raw`{"a":"\d","b":"x\ny"}`)).toEqual({
      a: "\\d",
      b: "x\ny",
    });
    expect(repairToolArgumentsText(String.raw`{"a":"say \"hi\" \d+"}`)).toEqual({
      a: 'say "hi" \\d+',
    });
  });

  it("does not look at very long text", () => {
    expect(
      repairToolArgumentsText(`{"a":"${"x".repeat(TOOL_ARGUMENT_REPAIR_MAX_CHARS)}",}`),
    ).toBeUndefined();
  });

  it("keeps a __proto__ key as data", () => {
    const repaired = repairToolArgumentsText('{"__proto__":{"x":1},}');
    expect(Object.hasOwn(repaired!, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });
});
