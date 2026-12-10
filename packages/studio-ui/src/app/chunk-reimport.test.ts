import { expect, it, vi } from "vitest";
import { reimportGraph } from "./chunk-reimport.js";

function indexed(text: string, specifiers: readonly string[], dynamic?: string): string {
  let end = 0;
  const ranges = specifiers.map((value) => {
    const start = text.indexOf(value, end);
    end = start + value.length;
    return value === dynamic ? [start, end, true] : [start, end];
  });
  return `// studio-imports:${JSON.stringify(ranges)}\n${text}`;
}

it("rebuilds failed static dependencies and reuses the healthy modules", async () => {
  const entry = "https://studio.test/assets/entry-AAAAAAAA.js";
  const shared = new URL("./chunk-BBBBBBBB.js", entry).href;
  const healthy = new URL("./chunk-CCCCCCCC.js", entry).href;
  const nested = new URL("./chunk-DDDDDDDD.js", entry).href;
  const lazy = new URL("./chunk-EEEEEEEE.js", entry).href;
  const sources = new Map([
    [`${entry}?retry=3`, indexed(
      `import{x}from"./chunk-BBBBBBBB.js";import"./chunk-BBBBBBBB.js";import{y}from"./chunk-CCCCCCCC.js";export const code='./agent.js',example='import"./chunk-BBBBBBBB.js"',later=()=>import("./chunk-EEEEEEEE.js");`,
      ['"./chunk-BBBBBBBB.js"', '"./chunk-BBBBBBBB.js"', '"./chunk-CCCCCCCC.js"', '"./chunk-EEEEEEEE.js"'], '"./chunk-EEEEEEEE.js"')],
    [`${shared}?retry=3`, indexed('export{x}from"./chunk-DDDDDDDD.js";', ['"./chunk-DDDDDDDD.js"'])],
    [`${nested}?retry=3`, indexed('import"./chunk-CCCCCCCC.js";export const x=1;', ['"./chunk-CCCCCCCC.js"'])],
  ]);
  const published: string[] = [];
  const result = { view: "loaded" };
  const source = vi.fn(async (url: string) => {
    const text = sources.get(url);
    if (text === undefined) throw new Error(`Unexpected source request: ${url}`);
    return text;
  });
  const load = vi.fn(async (url: string) => {
    if (url === healthy) return { y: true };
    if (url === "blob:test/3") return result;
    throw new Error(`Failed module: ${url}`);
  });

  await expect(reimportGraph(entry, 3, {
    load, source, publish: (text: string) => `blob:test/${published.push(text)}`,
  })).resolves.toBe(result);
  expect(source.mock.calls.flat()).toEqual([...sources.keys()]);
  expect(load.mock.calls.flat()).toEqual([shared, nested, healthy, "blob:test/3"]);
  expect(published).toEqual([
    `import"${healthy}";export const x=1;`,
    'export{x}from"blob:test/1";',
    `import{x}from"blob:test/2";import"blob:test/2";import{y}from"${healthy}";export const code='./agent.js',example='import"./chunk-BBBBBBBB.js"',later=()=>import("${lazy}");`,
  ]);
});

it("reuses a dependency an earlier retry recovered instead of requesting it again", async () => {
  const first = "https://studio.test/assets/first-AAAAAAAA.js", second = "https://studio.test/assets/second-FFFFFFFF.js";
  const shared = new URL("./chunk-BBBBBBBB.js", first).href;
  const sources = new Map([
    [`${first}?retry=1`, indexed('import"./chunk-BBBBBBBB.js";', ['"./chunk-BBBBBBBB.js"'])],
    [`${shared}?retry=1`, "export const x=1;"],
    [`${second}?retry=2`, indexed('import"./chunk-BBBBBBBB.js";', ['"./chunk-BBBBBBBB.js"'])],
  ]);
  const published: string[] = [];
  const source = vi.fn(async (url: string) => {
    const text = sources.get(url);
    if (text === undefined) throw new Error(`Unexpected source request: ${url}`);
    return text;
  });
  const load = vi.fn(async (url: string) => { if (url.startsWith("blob:")) return { url }; throw new Error(`Failed module: ${url}`); });
  const recovered = new Map<string, string>();
  const io = { load, source, publish: (text: string) => `blob:test/${published.push(text)}` };

  await expect(reimportGraph(first, 1, io, recovered)).resolves.toEqual({ url: "blob:test/2" });
  await expect(reimportGraph(second, 2, io, recovered)).resolves.toEqual({ url: "blob:test/3" });
  expect(source.mock.calls.flat()).toEqual([...sources.keys()]);
  expect(published[2]).toBe('import"blob:test/1";');
  expect(load.mock.calls.flat()).toEqual([shared, "blob:test/2", "blob:test/3"]);
});
