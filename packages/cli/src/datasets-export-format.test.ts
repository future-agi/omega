import { describe, expect, it } from "vitest";
import * as exportFormat from "./datasets-export-format.js";
import { datasetsCsv, datasetsCsvLines, datasetsLangsmith, datasetsLangsmithNote } from "./datasets-export-format.js";
import { decideLangsmithMapping, emptyNotCarried, langsmithRowValues, readLangsmithExample } from "./datasets-langsmith.js";
import { ownField } from "./own-fields.js";

const base = { source: null, createdAt: null };
const r = (id: string, input: unknown, output: unknown) => ({ id, input, output, ...base });

describe("datasets export CSV format", () => {
  it("writes id, input.* and expected.* columns with CRLF line ends, no BOM", () => {
    expect(datasetsCsv([r("a", { q: "hi", n: 1 }, { ans: "yo" })])).toBe("id,input.q,input.n,expected.ans\r\na,hi,1,yo\r\n");
  });
  it("writes only a header for no rows", () => {
    expect(datasetsCsv([])).toBe("id\r\n");
  });
  it("unions keys across rows in first-seen order and leaves absent cells empty", () => {
    expect(datasetsCsv([r("a", { y: "1", x: "2" }, { e: "3" }), r("b", { z: "4", y: "5" }, { d: "6", e: "7" })]))
      .toBe("id,input.y,input.x,input.z,expected.e,expected.d\r\na,1,2,,3,\r\nb,5,,4,7,6\r\n");
  });
  it("JSON-encodes non-string values and keeps strings raw", () => {
    expect(datasetsCsv([r("a", { n: 1.5, t: true, z: null, o: { k: [1, "x"] }, l: [1], s: "12" }, {})]))
      .toBe('id,input.n,input.t,input.z,input.o,input.l,input.s\r\na,1.5,true,null,"{""k"":[1,""x""]}",[1],12\r\n');
  });
  it("puts a non-object input or expected in one JSON column", () => {
    expect(datasetsCsv([r("a", "text", ["x"]), r("b", [1], null), r("c", null, "s")]))
      .toBe('id,input,expected\r\na,"""text""","[""x""]"\r\nb,[1],null\r\nc,null,"""s"""\r\n');
  });
  it("quotes cells holding a comma, quote, CR or LF and doubles inner quotes", () => {
    expect(datasetsCsv([r("a", { a: "x,y", b: 'say "hi"', c: "l1\nl2", d: "c\rr", e: "plain" }, null)]))
      .toBe('id,input.a,input.b,input.c,input.d,input.e,expected\r\na,"x,y","say ""hi""","l1\nl2","c\rr",plain,null\r\n');
  });
  it("quotes header cells that need it", () => {
    expect(datasetsCsv([r("a", { "a,b": "1", 'q"': "2" }, null)])).toContain('id,"input.a,b","input.q""",expected\r\n');
  });
  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"])("guards a formula-looking cell %j with a leading apostrophe", (value) => {
    const csv = datasetsCsv([r("a", { v: value }, null)]);
    expect(csv).toContain(`'${value}`);
    expect(csv).not.toMatch(new RegExp(`[,\\r\\n"]${value.replace(/[+@()=]/g, "\\$&")}`));
  });
  it("guards a negative number and a leading-dash id like any other cell", () => {
    expect(datasetsCsv([r("-x", { n: -5 }, null)])).toBe("id,input.n,expected\r\n'-x,'-5,null\r\n");
  });
  it("does not guard text that only contains a formula character later", () => {
    expect(datasetsCsv([r("a", { v: "a=b+c" }, null)])).toBe("id,input.v,expected\r\na,a=b+c,null\r\n");
  });
  it("refuses more than 1000 columns before yielding any line", () => {
    const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, i]));
    expect(datasetsCsv([r("a", keys(998), null)]).split("\r\n")[0]!.split(",")).toHaveLength(1000);
    const message = "This dataset has 1001 columns; CSV export stops at 1000. Use --format jsonl.";
    expect(() => datasetsCsv([r("a", keys(999), null)])).toThrow(message);
    expect(() => datasetsCsvLines([r("a", keys(500), null), r("b", keys(999), null)]).next()).toThrow(message);
  });
  it("guards a formula cell even when RegExp.prototype.test is replaced later", () => {
    const original = RegExp.prototype.test;
    let csv = "";
    try {
      RegExp.prototype.test = () => false;
      csv = datasetsCsv([r("a", { v: "=1+1", w: "x,y" }, null)]);
    } finally { RegExp.prototype.test = original; }
    expect(csv).toBe('id,input.v,input.w,expected\r\na,\'=1+1,"x,y",null\r\n');
  });
  it("reads own fields only and keeps a __proto__ key as a plain column", () => {
    const input = JSON.parse('{"__proto__":"p","k":"v"}') as unknown;
    expect(datasetsCsv([r("a", input, null)])).toBe("id,input.__proto__,input.k,expected\r\na,p,v,null\r\n");
  });
});

describe("datasets export LangSmith format", () => {
  const rowOf = (id: string, input: unknown, output: unknown, extra: Record<string, unknown> = {}) => ({ id, input, output, source: null, createdAt: null, ...extra });
  it("passes an object input and an object output through unchanged", () => {
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", { q: "hi", n: [1, { k: null }] }, { ans: "yo", score: 1 })]);
    expect(JSON.parse(result.text)).toMatchObject({ inputs: { q: "hi", n: [1, { k: null }] }, outputs: { ans: "yo", score: 1 } });
    expect(result.inputWraps).toBe(0); expect(result.outputWraps).toBe(0);
  });
  it("wraps a string input as {input} and a number output as {output}", () => {
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", "plain text", 42), rowOf("r2", [1, 2], true), rowOf("r3", null, "s")]);
    const lines = result.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.inputs)).toEqual([{ input: "plain text" }, { input: [1, 2] }, { input: null }]);
    expect(lines.map((line) => line.outputs)).toEqual([{ output: 42 }, { output: true }, { output: "s" }]);
    expect(result.inputWraps).toBe(3); expect(result.outputWraps).toBe(3);
  });
  it("gives outputs null when the row has no expected output", () => {
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", { q: 1 }, null)]);
    expect(JSON.parse(result.text)).toHaveProperty("outputs", null);
    expect(result.outputWraps).toBe(0);
  });
  it("carries a split and omits the key when there is none", () => {
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", { q: 1 }, null, { split: "test" }), rowOf("r2", { q: 2 }, null)]);
    const [first, second] = result.text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first).toHaveProperty("split", "test");
    expect(Object.hasOwn(second!, "split")).toBe(false);
    expect(result.splitRows).toBe(1);
  });
  it("puts the dataset and row id in metadata.omega, with the row's source and createdAt when it has them", () => {
    const source = { runId: "run-1", nodeId: "node-a", superstep: 3, entryId: null };
    const [first, second] = datasetsLangsmith("Sample_1", [rowOf("r1", { q: 1 }, null), rowOf("r2", { q: 2 }, null, { source, createdAt: "2026-01-02T03:04:05.000Z" })])
      .text.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(first!.metadata).toEqual({ omega: { dataset: "Sample_1", rowId: "r1" } });
    expect(second!.metadata).toEqual({ omega: { dataset: "Sample_1", rowId: "r2", source, createdAt: "2026-01-02T03:04:05.000Z" } });
  });
  it("writes one line per row in order, exact bytes, keys in a fixed order", () => {
    const source = { runId: "run-1", nodeId: "node-a", superstep: 3, entryId: null };
    const result = datasetsLangsmith("Sample_1", [
      rowOf("a", { q: "one" }, { a: 1 }, { split: "train" }),
      rowOf("b", "two", null),
      rowOf("c", { q: "three" }, 7, { source, createdAt: "2026-01-02T03:04:05.000Z" }),
    ]);
    expect(result.text).toBe(
      '{"inputs":{"input":{"q":"one"}},"outputs":{"output":{"a":1}},"split":"train","metadata":{"omega":{"dataset":"Sample_1","rowId":"a"}}}\n'
      + '{"inputs":{"input":"two"},"outputs":null,"metadata":{"omega":{"dataset":"Sample_1","rowId":"b"}}}\n'
      + '{"inputs":{"input":{"q":"three"}},"outputs":{"output":7},"metadata":{"omega":{"dataset":"Sample_1","rowId":"c","source":{"runId":"run-1","nodeId":"node-a","superstep":3,"entryId":null},"createdAt":"2026-01-02T03:04:05.000Z"}}}\n',
    );
    expect(result.inputWraps).toBe(3); expect(result.outputWraps).toBe(2); expect(result.splitRows).toBe(1);
    const asIs = datasetsLangsmith("Sample_1", [
      rowOf("x", { q: "one", lang: "en" }, { a: 1, ok: true }, { split: "base" }),
      rowOf("y", { q: "two" }, { a: 2 }),
    ]);
    expect(asIs.text).toBe(
      '{"inputs":{"q":"one","lang":"en"},"outputs":{"a":1,"ok":true},"split":"base","metadata":{"omega":{"dataset":"Sample_1","rowId":"x"}}}\n'
      + '{"inputs":{"q":"two"},"outputs":{"a":2},"metadata":{"omega":{"dataset":"Sample_1","rowId":"y"}}}\n',
    );
    expect(asIs.inputWraps).toBe(0); expect(asIs.outputWraps).toBe(0); expect(asIs.splitRows).toBe(1);
  });
  it("datasetsLangsmithNote: one note naming each wrapped side and why, or none when nothing was wrapped", () => {
    const tail = "; import --format langsmith reads them back as stored.";
    expect(datasetsLangsmithNote([rowOf("x", { q: "one", lang: "en" }, { a: 1, ok: true }), rowOf("y", { q: "two" }, { a: 2 })])).toBeUndefined();
    expect(datasetsLangsmithNote([])).toBeUndefined();
    expect(datasetsLangsmithNote([rowOf("x", { q: "one", lang: "en" }, { a: 1, ok: true }), rowOf("y", "two", { a: 2, b: 1 })]))
      .toBe(`note: inputs written as {"input": …} (rows had different shapes)${tail}`);
    expect(datasetsLangsmithNote([rowOf("x", { q: 1 }, null), rowOf("y", { q: 2 }, null)]))
      .toBe(`note: inputs written as {"input": …} (every row has the one key "q")${tail}`);
    expect(datasetsLangsmithNote([rowOf("x", { a: 1, b: 2 }, { x: 1, y: 2 }), rowOf("y", { c: 3 }, null)]))
      .toBe(`note: outputs written as {"output": …} (some rows have no output)${tail}`);
    expect(datasetsLangsmithNote([rowOf("x", { a: 1, b: 1 }, {}), rowOf("y", { c: 1 }, { x: 1, y: 1 })]))
      .toBe(`note: outputs written as {"output": …} (some outputs are {})${tail}`);
    expect(datasetsLangsmithNote([rowOf("x", { q: "a" }, "s"), rowOf("y", { q: "b" }, "t")]))
      .toBe(`note: inputs written as {"input": …} (every row has the one key "q") and outputs as {"output": …} (the stored values are not objects)${tail}`);
    expect(datasetsLangsmithNote([rowOf("r1", "plain text", 42), rowOf("r2", [1, 2], true), rowOf("r3", null, "s")]))
      .toBe(`note: inputs written as {"input": …} and outputs as {"output": …} (the stored values are not objects)${tail}`);
  });
  it("writes nothing for no rows", () => {
    expect(datasetsLangsmith("Sample_1", [])).toEqual({ text: "", inputWraps: 0, outputWraps: 0, splitRows: 0 });
  });
  it("keeps a __proto__ key in an input as data and reads own fields only", () => {
    const input = JSON.parse('{"__proto__":"p","k":"v"}') as unknown;
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", input, null)]);
    expect(result.text).toContain('"inputs":{"__proto__":"p","k":"v"}');
  });
  it("escapes C1 controls and line separators so every row stays one terminal-safe line", () => {
    const result = datasetsLangsmith("Sample_1", [rowOf("r1", { q: "a\u2028b\u0085c" }, null)]);
    expect(result.text).toContain('"q":"a\\u2028b\\u0085c"');
    expect(result.text.split("\n")).toHaveLength(2);
  });
  it("writes each line with the shared jsonLine the jsonl export uses, so both escape C1 and line separators alike", () => {
    const jsonLine = ownField(exportFormat, "jsonLine") as ((value: unknown) => string) | undefined;
    expect(typeof jsonLine).toBe("function");
    const input = { q: "a b\u0085c\u007fd e", r: 1 };
    expect(datasetsLangsmith("Sample_1", [rowOf("r1", input, null)]).text)
      .toBe(jsonLine!({ inputs: input, outputs: null, metadata: { omega: { dataset: "Sample_1", rowId: "r1" } } }));
  });
});

// The round trip: the export's text read back through the train's `datasets import --format langsmith` mapping
// (datasets-langsmith.ts, the real exported functions), the import's own line split and JSON.parse in front of them.
interface StoredRow { readonly id: string; readonly input: unknown; readonly output: unknown; readonly split?: string }
function readBack(rows: readonly StoredRow[]): { input: unknown; expected: unknown; split: string | undefined }[] {
  const text = datasetsLangsmith("Sample_1", rows.map((row) => ({ source: null, createdAt: null, ...row }))).text;
  const lines = text.split("\n");
  expect(lines.pop()).toBe("");
  const notCarried = emptyNotCarried();
  const examples = lines.map((line, index) => readLangsmithExample(`line ${index + 1}`, JSON.parse(line) as unknown, notCarried));
  const mapping = decideLangsmithMapping(examples, false);
  return examples.map((example) => {
    const values = langsmithRowValues(example, mapping);
    return { input: values.input, expected: values.output === undefined ? null : values.output.value, split: values.split };
  });
}
/** What the import must give back: the stored input and expected (null: none), and the split, `base` being no split. */
function stored(rows: readonly StoredRow[]): { input: unknown; expected: unknown; split: string | undefined }[] {
  return rows.map((row) => ({ input: row.input, expected: row.output, split: row.split === "base" ? undefined : row.split }));
}
const ROUND_TRIP_CASES: Record<string, readonly StoredRow[]> = {
  "objects with several keys": [
    { id: "a", input: { q: "one", lang: "en" }, output: { a: 1, ok: true }, split: "train" },
    { id: "b", input: { q: "two" }, output: { a: 2 }, split: "test" },
  ],
  "objects beside a row with no expected output": [
    { id: "a", input: { q: 1, r: 2 }, output: null },
    { id: "b", input: { q: 3 }, output: { a: 1, b: 2 } },
  ],
  "no expected output on any row": [
    { id: "a", input: { x: 1, y: 2 }, output: null },
    { id: "b", input: { x: 3 }, output: null },
  ],
  "one and the same key on every row": [
    { id: "a", input: { question: "one" }, output: { answer: "A" } },
    { id: "b", input: { question: "two" }, output: { answer: "B" } },
  ],
  "a single row with a single key": [{ id: "a", input: { question: "only" }, output: { answer: "only" } }],
  "single keys that differ": [
    { id: "a", input: { p: 1 }, output: { m: 1 } },
    { id: "b", input: { q: 2 }, output: { n: 2 } },
  ],
  "objects and scalars mixed": [
    { id: "a", input: { q: "one" }, output: 7 },
    { id: "b", input: "two", output: { a: 1, b: 2 } },
    { id: "c", input: [1, 2], output: true },
    { id: "d", input: null, output: "s" },
    { id: "e", input: { q: "five", r: 5 }, output: [1, { k: null }] },
  ],
  "an input object holding input beside a bare value": [
    { id: "a", input: { input: "x" }, output: { output: "y" } },
    { id: "b", input: "x", output: "y" },
  ],
  "empty objects": [
    { id: "a", input: { a: 1, b: 2 }, output: {} },
    { id: "b", input: {}, output: { c: 1, d: 2 } },
  ],
  "an empty object as the only expected output": [{ id: "a", input: { a: 1, b: 2 }, output: {} }],
  "splits, base among them": [
    { id: "a", input: { a: 1, b: 2 }, output: null, split: "base" },
    { id: "b", input: { a: 2 }, output: { o: 1, p: 2 }, split: "train" },
    { id: "c", input: { a: 3 }, output: { o: 3 } },
  ],
  "keys named __proto__ kept as data": [
    { id: "a", input: JSON.parse('{"__proto__":"p","k":"v"}') as unknown, output: JSON.parse('{"__proto__":{"x":1}}') as unknown },
  ],
};

describe("datasets export LangSmith format: round trip through datasets import --format langsmith", () => {
  it("gives every row back with its input, expected output and split, in every case", () => {
    for (const [name, rows] of Object.entries(ROUND_TRIP_CASES)) expect(readBack(rows), name).toStrictEqual(stored(rows));
  });
  it("gives single-key objects on every row back as the objects", () => {
    const rows: StoredRow[] = [
      { id: "a", input: { question: "one" }, output: { answer: "A" } },
      { id: "b", input: { question: "two" }, output: { answer: "B" } },
      { id: "c", input: { question: "three" }, output: { answer: "C" } },
    ];
    expect(readBack(rows)).toStrictEqual(stored(rows));
  });
  it("gives a mix of objects and scalars back as stored", () => {
    const rows: StoredRow[] = [
      { id: "a", input: { question: "first" }, output: { answer: "A" }, split: "train" },
      { id: "b", input: "second question", output: 7 },
      { id: "c", input: { question: "third" }, output: null },
    ];
    expect(readBack(rows)).toStrictEqual(stored(rows));
  });
  it("gives an input object holding input and a bare value back as two different rows", () => {
    const rows: StoredRow[] = [{ id: "a", input: { input: "x" }, output: null }, { id: "b", input: "x", output: null }];
    expect(readBack(rows)).toStrictEqual(stored(rows));
  });
  it("gives an empty-object expected output back as an empty object", () => {
    const rows: StoredRow[] = [{ id: "a", input: { a: 1, b: 2 }, output: {} }, { id: "b", input: { a: 3, b: 4 }, output: { c: 1, d: 2 } }];
    expect(readBack(rows)).toStrictEqual(stored(rows));
  });
});
