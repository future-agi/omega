import { getIndentation, StringStream } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { jsonLanguage, jsonToken } from "./json-language.js";

function tokens(line: string): [string, string | null][] {
  const stream = new StringStream(line, 2, 2);
  const out: [string, string | null][] = [];
  while (!stream.eol()) {
    stream.start = stream.pos;
    const name = jsonToken(stream);
    if (name !== null) out.push([stream.current(), name]);
  }
  return out;
}

describe("jsonToken", () => {
  it("names keys, strings, numbers and atoms", () => {
    expect(tokens('{"a b": "x\\"y", "n": -1.5e3, "t": true, "z": null}')).toEqual([
      ['"a b"', "propertyName"], ['"x\\"y"', "string"], ['"n"', "propertyName"], ["-1.5e3", "number"],
      ['"t"', "propertyName"], ["true", "atom"], ['"z"', "propertyName"], ["null", "atom"]
    ]);
  });
  it("keeps an unterminated string as one token", () => {
    expect(tokens('["abc')).toEqual([['"abc', "string"]]);
  });
});

describe("jsonLanguage indentation", () => {
  const at = (doc: string, line: number) => {
    const state = EditorState.create({ doc, extensions: [jsonLanguage] });
    return getIndentation(state, state.doc.line(line).from);
  };
  it("indents one unit inside an object or array and puts a closer back out", () => {
    expect(at('{\n"a": 1', 2)).toBe(2);
    expect(at('{\n  "a": [\n1', 3)).toBe(4);
    expect(at('{\n  "a": [\n  ]\n}', 4)).toBe(0);
    expect(at('{\n  "a": [\n]', 3)).toBe(2);
  });
});
