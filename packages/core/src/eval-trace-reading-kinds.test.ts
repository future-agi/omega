import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The trace-reading judge tables are kept by hand: a judge marked trace-reading fails as "trace
 * unavailable" on a sink that cannot list, and one that is not is scored against an empty trace. A
 * trace-reading judge added later and left unmarked would quietly pass `trace.excludes`-style checks on
 * a write-only sink. TypeScript forces a row for every kind; this test checks that each row says what
 * the scorer's own `case` body does, by reading whether that body touches `traceEvents`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/** Each `case "<kind>"` of `functionName`'s switch, mapped to whether its body reads `traceEvents`. */
function scorerReadsTrace(file: string, functionName: string): Map<string, boolean> {
  const source = readFileSync(join(HERE, file), "utf8");
  const start = source.indexOf(`function ${functionName}(`);
  expect(start, `${functionName} must exist in ${file}`).toBeGreaterThan(-1);
  const body = source.slice(source.indexOf("{\n", start), source.indexOf("\n}\n", start));
  const switchAt = body.indexOf("switch (spec.kind)");
  expect(switchAt, `${functionName} must switch on spec.kind`).toBeGreaterThan(-1);
  // A value computed from the trace before the switch would hide a read from the per-case check below.
  expect(body.slice(0, switchAt), `${functionName} reads traceEvents before its switch`).not.toContain("traceEvents");

  const reads = new Map<string, boolean>();
  let pending: string[] = [];
  for (const part of body.slice(switchAt).split(/\n {4}case "/).slice(1)) {
    const label = part.slice(0, part.indexOf('"'));
    const rest = part.slice(part.indexOf('"') + 1);
    pending.push(label);
    if (rest.startsWith(":") && rest.slice(1).trim() === "") {
      continue; // a fall-through label shares the next body
    }
    for (const kind of pending) {
      reads.set(kind, rest.includes("traceEvents"));
    }
    pending = [];
  }
  return reads;
}

/** The `"<kind>": true|false` rows of the table named `tableName` in `file`. */
function tableRows(file: string, tableName: string): Map<string, boolean> {
  const source = readFileSync(join(HERE, file), "utf8");
  const start = source.indexOf(`const ${tableName}:`);
  expect(start, `${tableName} must exist in ${file}`).toBeGreaterThan(-1);
  const block = source.slice(start, source.indexOf("\n};", start));
  return new Map([...block.matchAll(/^\s+"([^"]+)": (true|false),?$/gm)].map((match) => [match[1]!, match[2] === "true"]));
}

describe("trace-reading judge tables", () => {
  for (const { file, table, scorerFile, scorer, minimum } of [
    { file: "workflow-evals.ts", table: "WORKFLOW_JUDGE_READS_TRACE", scorerFile: "workflow-evals.ts", scorer: "scoreWorkflowJudge", minimum: 50 },
    { file: "eval-judge-checks.ts", table: "JUDGE_READS_TRACE", scorerFile: "evals.ts", scorer: "scoreJudge", minimum: 12 }
  ]) {
    it(`${table} marks exactly the kinds whose ${scorer} case reads traceEvents`, () => {
      const rows = tableRows(file, table);
      const reads = scorerReadsTrace(scorerFile, scorer);
      // A drifted parser returning a handful of kinds would pass the comparison vacuously.
      expect(reads.size).toBeGreaterThanOrEqual(minimum);
      expect([...rows.keys()].sort()).toEqual([...reads.keys()].sort());
      const wrong = [...reads].filter(([kind, readsTrace]) => rows.get(kind) !== readsTrace).map(([kind]) => kind);
      expect(wrong, `rows that disagree with what ${scorer} reads`).toEqual([]);
    });
  }
});
