import ts from "typescript";
import { expect, it } from "vitest";
import { indexImports } from "../../build/app-bundle.mjs";
import { importSpans } from "./chunk-reimport.js";

const INDEX = "// studio-imports:";
const read = (indexed: string) => {
  const line = indexed.indexOf("\n");
  const text = indexed.slice(line + 1);
  return { text, spans: importSpans(JSON.parse(indexed.slice(INDEX.length, line)) as number[], text) };
};

it("writes one number per import literal and reads back the literal's span", () => {
  const source = `import{x}from"./chunk-BBBBBBBB.js";import"./chunk-CCCCCCCC.js";export{y}from"./chunk-DDDDDDDD.js";` +
    `const code='import"./chunk-BBBBBBBB.js"',later=()=>import("./ForkPanel-EEEEEEEE.js"),other=()=>import('./chunk-FFFFFFFF.js');`;
  const indexed = indexImports(ts, "chunk-AAAAAAAA.js", source);
  expect(indexed.slice(0, indexed.indexOf("\n"))).toMatch(/^\/\/ studio-imports:\[(-?\d+,)*-?\d+\]$/);
  const { text, spans } = read(indexed);
  expect(text).toBe(source);
  expect(spans.map(([start, end, dynamic]) => [text.slice(start, end), dynamic === true])).toEqual([
    ['"./chunk-BBBBBBBB.js"', false],
    ['"./chunk-CCCCCCCC.js"', false],
    ['"./chunk-DDDDDDDD.js"', false],
    ['"./ForkPanel-EEEEEEEE.js"', true],
    ["'./chunk-FFFFFFFF.js'", true]
  ]);
});

it("leaves a chunk without import literals as it is", () => {
  expect(indexImports(ts, "chunk-AAAAAAAA.js", "export const x=1;")).toBe("export const x=1;");
});

it("reads the pair form of an index as it is", () => {
  const text = 'import"./chunk-BBBBBBBB.js";';
  expect(importSpans([[6, 27]], text)).toEqual([[6, 27]]);
});
