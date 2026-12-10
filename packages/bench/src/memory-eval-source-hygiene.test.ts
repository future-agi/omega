import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * NO TRACKED SOURCE IN THIS HARNESS MAY CONTAIN A LITERAL NUL BYTE.
 *
 * ## Why this exists, and it is not hypothetical twice over
 *
 * `memory-eval-run.ts:325` shipped `name ?? "<NUL>default"` — the memo key for "the default embedder
 * arm", written as a LITERAL NUL byte rather than the `\u0000` escape. One byte, and the consequences
 * are all in the tooling a reviewer depends on:
 *
 *  - **git treats the file as binary.** `git diff` on the orchestrator that assembles every published
 *    number prints `Binary files differ` and no hunks. A change to the ranking arm review nobody can
 *    see is a change nobody reviewed.
 *  - **grep reports `Binary file … matches` and prints no line.** Every audit in this program that
 *    greps for a symbol across `packages/bench/src` silently skipped this file.
 *
 * This program has already paid for the same byte once: commit `1a616c89`, *"a NUL byte I wrote made my
 * own probe a binary blob to git"*. It was fixed in that probe and left standing in the runner, because
 * `scripts/check-repository-hygiene.mjs` checks for a NUL in a PATH (`path.includes("\0")`) and never
 * in a file's CONTENT. So it was not caught by a gate; it was caught by a `grep` that returned nothing
 * for a symbol that was definitely there.
 *
 * The fix keeps the runtime value BIT-IDENTICAL — `"\u0000default"` is the same string the literal was
 * — so the memo key's collision-proofness is untouched and no measurement moves.
 *
 * This test is deliberately scoped to `packages/bench/src`, which is this lane's surface. The
 * repository-wide version belongs in the hygiene gate and is reported as a gap rather than silently
 * added to a shared script other lanes are running against.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      return sourceFiles(full);
    }
    return entry.endsWith(".ts") || entry.endsWith(".mts") ? [full] : [];
  });
}

describe("memory-eval source hygiene", () => {
  it("has no literal NUL byte in any harness source", () => {
    const offenders: string[] = [];
    const files = sourceFiles(HERE);
    // A drifted walker finding nothing would pass this vacuously.
    expect(files.length, "the source walk found nothing; this test would pass vacuously").toBeGreaterThan(10);
    for (const file of files) {
      const bytes = readFileSync(file);
      const at = bytes.indexOf(0);
      if (at !== -1) {
        const line = bytes.subarray(0, at).toString("utf8").split("\n").length;
        offenders.push(`${file.slice(HERE.length + 1)}:${line}`);
      }
    }
    expect(
      offenders,
      "A literal NUL byte makes a tracked TypeScript file BINARY to git (no diff hunks) and to grep " +
        "(no matching line). Write the escape `\\u0000` instead; the runtime string is identical."
    ).toEqual([]);
  });
});
