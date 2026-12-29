import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { aheadStep, compiledAhead } from "./bundle-compiled-ahead.mjs";

let loads = 0; // Node gives the same module again for the same text
const load = (text) =>
  import(`data:text/javascript,${encodeURIComponent(`${text}\n// ${(loads += 1)}`)}`);

const SOURCE = `import path from "node:path";
export const early = big(1);
export function big(x, ...rest) { return path.join("a", String(x), ...rest.map((one) => inner(one))); function inner(y) { return "i" + y; } }
export async function* many(n) { for (let i = 0; i < n; i += 1) yield i; }
export class Box {
  #secret = 7;
  constructor(extra) { this.extra = extra; }
  async open(by = 1, { times } = { times: 2 }) {
    return this.wrap(async () => { const more = (z) => this.#secret * z; return more(by) * times + this.extra; });
  }
  wrap(work) { return work(); }
}
export const table = {
  factor: 3,
  async run(value) { return value * this.factor; },
  plain: (a, b) => ({ a, b }),
  one: a => a + 1,
};
let later;
later = async (value) => { const text = "x => (y"; return text + value; };
export const call = (value) => later(value);
function once() { once = () => 2; return 1; }
export const twice = () => [once(), once()];
`;
const ALL = [
  "big",
  "big/inner",
  "many",
  "open",
  "open/this.wrap()",
  "open/this.wrap()/more",
  "run",
  "plain",
  "one",
  "later",
  "once",
];

async function results(text) {
  const m = await load(text);
  const seen = [];
  for await (const one of m.many(3)) seen.push(one);
  const box = new m.Box(5);
  return [
    m.early,
    m.big(2, 3, 4),
    m.big.name,
    m.big.length,
    seen,
    await box.open(),
    await box.open(2, { times: 10 }),
    Object.getOwnPropertyNames(m.Box.prototype),
    Object.keys(box),
    await m.table.run(4),
    m.table.plain(1, 2),
    m.table.one(1),
    Object.keys(m.table),
    await m.call("!"),
    m.twice(),
  ];
}

test("functions of every kind do the same in parentheses, each alone and all together", async () => {
  const before = await results(SOURCE);
  for (const ways of [...ALL.map((one) => [one]), ALL, [...ALL].reverse(), "all"])
    assert.deepEqual(await results(compiledAhead("a.js", SOURCE, ways)), before, String(ways));
});

/** What Node's compile cache keeps of a program, in bytes. */
function kept(text) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ahead-"));
  try {
    const cache = path.join(dir, "cache");
    mkdirSync(cache);
    writeFileSync(path.join(dir, "one.mjs"), text);
    execFileSync(process.execPath, [path.join(dir, "one.mjs")], {
      env: { PATH: process.env.PATH, NODE_COMPILE_CACHE: cache },
    });
    return readdirSync(cache, { recursive: true })
      .map((name) => statSync(path.join(cache, name)))
      .filter((one) => one.isFile())
      .reduce((all, one) => all + one.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the compile cache holds the code of such a function, and of none that is written as before, though both are called", () => {
  const lines = Array.from(
    { length: 2_000 },
    (_, i) => `  if (x === ${i}) all.push({ at: ${i}, next: x + ${i} });`,
  ).join("\n");
  const text = `function big(x) {\n  const all = [];\n${lines}\n  return all;\n}\nbig(3);\n`;
  const before = kept(text);
  const after = kept(compiledAhead("one.js", text, ["big"]));
  assert.ok(before > 0 && after > 20 * before, `${before} bytes before, ${after} after`);
});

test("what cannot be written that way is named, and so is a function that is gone", () => {
  assert.throws(
    () => compiledAhead("a.js", "const a = () => arguments[0];", ["a"]),
    /a\.js: a cannot be written/u,
  );
  assert.throws(
    () => compiledAhead("a.js", "export default function a() {}", ["a"]),
    /default export/u,
  );
  assert.throws(
    () => compiledAhead("a.js", "(class { m() {} });", ["m"]),
    /its class has no name/u,
  );
  assert.throws(() => compiledAhead("a.js", "function b() {}", ["a"]), /has 0 functions a/u);
  assert.throws(
    () => compiledAhead("a.js", "{ function a() {} } { function a() {} }", ["a"]),
    /has 2 functions a/u,
  );
  const step = aheadStep({ "x/dist/a.js": ["a"] });
  assert.equal(step.apply("x/dist/other.js", "function a() {}"), "function a() {}");
  assert.throws(() => step.assertApplied(), /x\/dist\/a\.js/u);
  assert.match(step.apply("x/dist/a.js", "function a() {}"), /var a = \(function\(\) \{\}\)/u);
  step.assertApplied();
});
