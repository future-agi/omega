import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chunkJsonDocument, chunkJsonLinesDocument } from "./ingest/chunk-json.js";
import { jsonFaultPlace, parseJsonOfFile } from "./json-fault.js";
import { parsePortableMemoryBundle } from "./memory-portability-transfer.js";
import { loadMemoryPromotionQueueState } from "./memory-promotion-queue-state.js";

const VALUE = ["zqv", "wkx", "jyp"].join("");
const BROKEN = `{\n  "note": ${VALUE}\n}`;
const PLACE = " at line 2 column 11";

function quotesNothing(text: string): void {
  for (let at = 0; at + 4 <= VALUE.length; at += 1)
    expect(text).not.toContain(VALUE.slice(at, at + 4));
}
const message = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("nothing was thrown");
};

describe("the place of a fault in JSON", () => {
  it.each([
    ["a bare word", BROKEN, PLACE],
    ["a bare word at the start", VALUE, " at line 1 column 1"],
    [
      "a bare word late in a long text",
      `{"a": "${"y".repeat(5_000)}",\n"b": ${VALUE}}`,
      " at line 2 column 6",
    ],
    [
      "an earlier part that is cut short when read alone",
      `[true, null, -1.5e3, "\\u00e9", ${VALUE}]`,
      " at line 1 column 32",
    ],
    ["a comma too many", '{\n  "a": 1,\n}', " at line 3 column 1"],
    ["a missing comma", '{"a": 1 "b": 2}', " at line 1 column 9"],
    ["single quotes", "{'a': 1}", " at line 1 column 2"],
    ["more after the end", "{} {}", " at line 1 column 4"],
    ["a text that ends too early", '{"a": 1', " at line 1 column 8"],
    ["nothing", "", " at line 1 column 1"],
    ["only undefined", "undefined", " at line 1 column 1"],
    ["only an object as text", "[object Object]", " at line 1 column 2"],
    ["NaN and more", "NaN[1]", " at line 1 column 1"],
  ])("%s", (_name, text, place) => {
    expect(jsonFaultPlace(text)).toBe(place);
    const said = message(() => parseJsonOfFile(text, "a.json"));
    expect(said).toBe(`a.json is not valid JSON${place}`);
  });

  it("gives the value of a file that is right", () => {
    expect(parseJsonOfFile('{"a": [1]}', "a.json")).toEqual({ a: [1] });
  });
});

describe("a broken file that a memory reads", () => {
  it("a document and a line of a document", () => {
    const config = { targetTokens: 100, maxTokens: 200 };
    const document = (text: string) => ({ id: "d", text }) as never;
    const whole = message(() => chunkJsonDocument(document(BROKEN), config));
    expect(whole).toContain(`does not parse${PLACE}`);
    const later = message(() => chunkJsonDocument(document(`\uFEFF\n ${VALUE}\n`), config));
    expect(later).toContain("does not parse at line 2 column 2");
    const lines = message(() =>
      chunkJsonLinesDocument(document(`{"a": 1}\n{"b": ${VALUE}}`), config),
    );
    expect(lines).toContain("line 2 does not parse");
    quotesNothing(whole + later + lines);
  });

  it("a bundle and the state of a promotion queue", async () => {
    const said = JSON.stringify(parsePortableMemoryBundle(BROKEN));
    expect(said).toContain(`not JSON${PLACE}`);
    const root = mkdtempSync(join(tmpdir(), "omega-broken-json-"));
    try {
      const file = join(root, "queue.json");
      writeFileSync(file, BROKEN);
      const state = await loadMemoryPromotionQueueState(file).catch(
        (error: Error) => error.message,
      );
      expect(state).toContain(`${file} is not JSON${PLACE}`);
      quotesNothing(said + String(state));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
