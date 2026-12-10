// The Checkpoint blocks on the tutorial page: `checkpoint.ts <step>` prints exactly these lines, and
// leaves no temporary directory behind.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./checkpoint.ts";
import { ANSWER_1, ANSWER_FIXED, LESSON } from "./recorded.ts";

const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  "1": [
    "file_list refused: Sandbox path escapes root: ..",
    "file_read src/math.mjs (1 line)",
    "shell refused: Tool approval is required, but no approval handler is configured.",
    `answer: ${ANSWER_1}`
  ],
  "2": [
    "file_read src/math.mjs (1 line)",
    "shell exit 1: FAIL add(2, 3) = -1",
    "edit_file src/math.mjs (1 replacement)",
    "edit_file refused: only files under src/ may change",
    "shell exit 0: PASS add(2, 3) = 5",
    "approved: shell node test.mjs",
    "approved: edit_file src/math.mjs",
    "denied: edit_file test.mjs",
    "approved: shell node test.mjs",
    `answer: ${ANSWER_FIXED}`
  ],
  "3": [
    "process: stopped",
    "receipt: passed",
    "promotion: promote",
    "tokens charged: 240 of 20000",
    "project src/math.mjs: export const add = (a, b) => a + b;"
  ],
  "4": [
    "audit trail: 4 entries",
    "  approved: shell node test.mjs",
    "  approved: edit_file src/math.mjs",
    "  denied: edit_file test.mjs",
    "  approved: shell node test.mjs",
    "after stop: HarnessSdkError (stopped)",
    "after a restart: 4 entries"
  ],
  "5": [
    "first run: recalled 0 lesson(s), 1 denied, check passed",
    "second run: recalled 1 lesson(s), 0 denied, check passed",
    `lesson: ${LESSON}`
  ]
};

const leftovers = (dir: string) =>
  readdirSync(dir).filter((name) => name.startsWith("omega-coding-checkpoint-")).sort();

/** A TMPDIR of the test's own: another run of this suite on the machine makes and deletes its
 * directories in the shared one, which made the leftover check flaky. os.tmpdir() reads TMPDIR on each call. */
function privateTmpdir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-coding-test-"));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

for (const [step, expected] of Object.entries(EXPECTED)) {
  test(`checkpoint ${step} prints its Checkpoint`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    const dir = privateTmpdir(t);
    await main(step);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), expected);
    assert.deepEqual(leftovers(dir), [], "the checkpoint deletes its temporary directory");
  });
}

test("an unknown step names the steps there are", async () => {
  await assert.rejects(main("9"), /No tutorial step 9; the steps are 1, 2, 3, 4, 5\./);
});
