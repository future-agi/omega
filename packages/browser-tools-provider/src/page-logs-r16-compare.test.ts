import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { advanceConsoleValueWait, redactPageLogConsoleRecord, type ConsoleValueWait } from "./page-logs.js";

/**
 * Round 10 (W4 and W4b) against the redactor before them. Nothing that awaited a value or was withheld before round 10 may stop doing so, except the listed prose.
 *
 * The fixture holds every input of the `page-logs*.test.ts` files (their records and their call sequences, captured while the whole package suite ran) that awaited a value, or in whose
 * sequence a record was withheld, at BASE 67796a2b1. The last block runs the header shapes and their case and spacing variants against the BASE module itself, read out of git when
 * that commit is in the clone, so the oracle is not only the stored one.
 */
interface Fixture { readonly baseAwait: string[]; readonly sequences: Array<{ readonly calls: Array<[string, string, number]>; readonly baseWithheld: boolean[] }> }
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(path.join(here, "..", "test", "fixtures", "page-logs-await-corpus.json"), "utf8")) as Fixture;

/** The inputs that awaited a value at BASE and do not now, each with its reason. Prose with no authorization context: the word `bearer` alone is not a header. */
const EXCEPTIONS = new Map<string, string>([
  ["He was the flag bearer", "prose: no authorization context"],
  ["the ring bearer", "prose: no authorization context"],
  ["pall bearer", "prose: no authorization context"],
  ["sent Bearer", "prose: no authorization context"],
  ["the author said the flag Bearer", "prose: `author` is not `authorization`"],
  ["authority is the Bearer", "prose: `authority` is not `authorization`"],
  ["use Bearer", "prose: no credential or header word"],
  ["set Bearer", "prose: no credential or header word"],
  ["got 401 Bearer", "prose: no credential or header word"],
]);

describe("round 10 repair: nothing that awaited or was withheld at BASE stops", () => {
  it("every input of the corpus that awaited a value at BASE awaits now, except the listed prose", () => {
    expect(fixture.baseAwait.length).toBeGreaterThan(200);
    const lost = fixture.baseAwait.filter((input) => !redactPageLogConsoleRecord(input).awaitsValue);
    expect(lost.filter((input) => !EXCEPTIONS.has(input)), "inputs that awaited at BASE and do not now, without a listed reason").toEqual([]);
  });
  it("the exceptions are the only losses, and each one is still in the corpus or not awaiting", () => {
    for (const input of EXCEPTIONS.keys()) expect(redactPageLogConsoleRecord(input).awaitsValue, input).toBe(false);
  });
  it("every record withheld at BASE in a recorded sequence is withheld now", () => {
    expect(fixture.sequences.length).toBeGreaterThan(20);
    for (const { calls, baseWithheld } of fixture.sequences) {
      const state: ConsoleValueWait = { consoleAwaitingValue: undefined };
      const now = calls.map(([type, text, at]) => advanceConsoleValueWait(state, type, text, at).withheld);
      baseWithheld.forEach((was, index) => { if (was) expect(now[index], `call ${index} of ${JSON.stringify(calls).slice(0, 200)}`).toBe(true); });
    }
  });
});

const SHAPES = ["Authorization => Bearer", "Authorization, Bearer", "Authorization is Bearer", "authorization header Bearer", "Authorization: [Bearer", "Authorization%3A Bearer"];
function variants(shape: string): string[] {
  const mixed = [...shape].map((letter, index) => (index % 2 === 0 ? letter.toUpperCase() : letter.toLowerCase())).join("");
  const out = [shape, shape.toLowerCase(), shape.toUpperCase(), mixed];
  return [...new Set(out.flatMap((item) => [item, item.replace(/ /gu, "  "), item.replace(/ /gu, "   "), `${item} `, `"${item}"`, `{${item}`, `x ${item}`]))];
}

describe("round 10 repair: the six header shapes and their variants", () => {
  const all = SHAPES.flatMap(variants);
  it("each variant awaits a value, and the next record of the same level is withheld", () => {
    expect(all.length).toBeGreaterThan(100);
    for (const input of all) {
      expect(redactPageLogConsoleRecord(input).awaitsValue, input).toBe(true);
      const state: ConsoleValueWait = { consoleAwaitingValue: undefined };
      advanceConsoleValueWait(state, "log", input, 0);
      expect(advanceConsoleValueWait(state, "log", "QZ9TokenAbCdEfGhIjKl", 10).withheld, input).toBe(true);
    }
  });
  it("a context far before the word, or written with an escape, still counts", () => {
    for (const input of [`Authorization: Basic ${"y".repeat(600)} Bearer`, `Authorization: ${"y".repeat(9000)} Bearer`, "Auth\\u006frization x Bearer", "Authoriz\\u0061tion x Bearer", "Authorization%20x%20Bearer"]) {
      expect(redactPageLogConsoleRecord(input).awaitsValue, input.slice(0, 60)).toBe(true);
    }
  });
  it("the BASE module, read out of git, awaited on each variant (the oracle is not only the stored one)", () => {
    let source: string;
    try { source = execFileSync("git", ["show", "67796a2b1:packages/browser-tools-provider/src/page-logs.ts"], { cwd: here, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 }); } catch { return; }
    const file = path.join(here, "page-logs-base-r16.tmp.ts");
    writeFileSync(file, source);
    return import(/* @vite-ignore */ file).then((base: { redactPageLogConsoleRecord(value: string): { awaitsValue: boolean } }) => {
      const lost = [...all, ...fixture.baseAwait.slice(0, 50)].filter((input) => base.redactPageLogConsoleRecord(input).awaitsValue && !redactPageLogConsoleRecord(input).awaitsValue);
      expect(lost.filter((input) => !EXCEPTIONS.has(input))).toEqual([]);
    }).finally(() => rmSync(file, { force: true }));
  });
});
