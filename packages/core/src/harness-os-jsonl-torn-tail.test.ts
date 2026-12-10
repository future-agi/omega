import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import { withJsonlAppendBoundarySync } from "./harness-os/runtime/jsonl-append-boundary.js";
import { appendJsonlSync, readJsonlSync } from "./harness-os/runtime/persistence.js";

type AppendOptions = NonNullable<Parameters<typeof appendJsonlSync>[2]>;
interface TailCase {
  readonly id: string;
  readonly initial: string | undefined;
  readonly separator: string;
  readonly prior: readonly { readonly seq: number }[];
  readonly skipped: number;
}

const CASES: readonly TailCase[] = [
  { id: "T01 missing", initial: undefined, separator: "", prior: [], skipped: 0 },
  { id: "T02 empty", initial: "", separator: "", prior: [], skipped: 0 },
  { id: "T03 newline-terminated", initial: '{"seq":0}\n', separator: "", prior: [{ seq: 0 }], skipped: 0 },
  { id: "T04 torn", initial: '{"v":2,', separator: "\n", prior: [], skipped: 1 },
  { id: "T05 complete but unterminated", initial: '{"seq":0}', separator: "\n", prior: [{ seq: 0 }], skipped: 0 }
];
const MODES: readonly { readonly id: string; readonly options: AppendOptions | undefined }[] = [
  { id: "M01 omitted options", options: undefined },
  { id: "M02 empty options", options: {} },
  { id: "M03 durable only", options: { durable: true } },
  { id: "M04 explicit separation", options: { separateUnterminatedTail: true } }
];

function withTempLog(run: (filePath: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "omega-jsonl-tail-"));
  try {
    run(join(dir, "ledger.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function append(filePath: string, value: { readonly seq: number }, options: AppendOptions | undefined): void {
  if (options === undefined) {
    appendJsonlSync(filePath, value);
  } else {
    appendJsonlSync(filePath, value, options);
  }
}

describe("JSONL append boundaries", () => {
  for (const tail of CASES) {
    it(`${tail.id}: the boundary probe changes only the append buffer`, () => {
      withTempLog((filePath) => {
        if (tail.initial !== undefined) writeFileSync(filePath, tail.initial, "utf8");
        const line = Buffer.from('{"seq":1}\n', "utf8");
        const prepared = withJsonlAppendBoundarySync(filePath, line);
        expect(prepared.equals(Buffer.from(`${tail.separator}{"seq":1}\n`, "utf8")), "boundary bytes match").toBe(true);
        expect(line.equals(Buffer.from('{"seq":1}\n', "utf8")), "input buffer is unchanged").toBe(true);
        expect((prepared === line) === (tail.separator === ""), "clean tails reuse the append buffer").toBe(true);
        if (tail.initial === undefined) {
          expect(existsSync(filePath) === false, "probing does not create a missing file").toBe(true);
        } else {
          expect(readFileSync(filePath, "utf8") === tail.initial, "probing does not alter existing bytes").toBe(true);
        }
      });
    });

    for (const mode of MODES) {
      it(`${tail.id} / ${mode.id}: appends remain individually replayable`, () => {
        withTempLog((filePath) => {
          if (tail.initial !== undefined) writeFileSync(filePath, tail.initial, "utf8");
          append(filePath, { seq: 1 }, mode.options);
          append(filePath, { seq: 2 }, mode.options);

          const expectedBytes = `${tail.initial ?? ""}${tail.separator}{"seq":1}\n{"seq":2}\n`;
          expect(readFileSync(filePath, "utf8") === expectedBytes, "only the required boundary is inserted").toBe(true);
          const replay = readJsonlSync<{ readonly seq: number }>(filePath);
          expect(isDeepStrictEqual(replay.records, [...tail.prior, { seq: 1 }, { seq: 2 }]), "every appended record survives replay").toBe(true);
          expect(replay.skipped === tail.skipped, "only the pre-existing torn line is skipped").toBe(true);
        });
      });
    }
  }

  it("T06 explicit false retains the legacy torn-tail opt-out", () => {
    withTempLog((filePath) => {
      writeFileSync(filePath, '{"v":2,', "utf8");
      appendJsonlSync(filePath, { seq: 1 }, { separateUnterminatedTail: false });
      appendJsonlSync(filePath, { seq: 2 }, { separateUnterminatedTail: false });
      expect(readFileSync(filePath, "utf8") === '{"v":2,{"seq":1}\n{"seq":2}\n', "opt-out does not insert a separator").toBe(true);
      const replay = readJsonlSync<{ readonly seq: number }>(filePath);
      expect(isDeepStrictEqual(replay.records, [{ seq: 2 }]), "opt-out preserves the legacy lost-record behavior").toBe(true);
      expect(replay.skipped === 1, "the concatenated first append is malformed").toBe(true);
    });
  });

  it("T07 a later torn write does not consume the next default append", () => {
    withTempLog((filePath) => {
      appendJsonlSync(filePath, { seq: 0 });
      writeFileSync(filePath, '{"v":2,', { flag: "a" });
      appendJsonlSync(filePath, { seq: 1 });
      appendJsonlSync(filePath, { seq: 2 });
      expect(readFileSync(filePath, "utf8") === '{"seq":0}\n{"v":2,\n{"seq":1}\n{"seq":2}\n', "the prior prefix and torn bytes are preserved").toBe(true);
      const replay = readJsonlSync<{ readonly seq: number }>(filePath);
      expect(isDeepStrictEqual(replay.records, [{ seq: 0 }, { seq: 1 }, { seq: 2 }]), "records on both sides of the torn write survive").toBe(true);
      expect(replay.skipped === 1, "only the injected fragment is skipped").toBe(true);
    });
  });
});
