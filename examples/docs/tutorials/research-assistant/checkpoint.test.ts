// The Checkpoint blocks on the tutorial page: `checkpoint.ts <step>` prints exactly these lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checkpoint.ts";
import { ANSWER_1, BRIEF, CLAIMS, FINDING_LOCKING, FINDING_WRITERS, withSource } from "./recorded.ts";

const EXPECTED: Readonly<Record<string, readonly string[]>> = {
  "1": [
    'web_search "SQLite concurrent writers": 2 hit(s)',
    'web_search "SQLite busy timeout": 1 hit(s)',
    "web_fetch https://sqlite.org/wal.html (Write-Ahead Logging)",
    "web_fetch https://sqlite.org/c3ref/busy_timeout.html (Set A Busy Timeout)",
    `answer: ${ANSWER_1}`
  ],
  "2": [
    "superstep 0: input",
    "superstep 1: writers, locking",
    "superstep 2: findings",
    "superstep 3: final",
    `writers: ${FINDING_WRITERS}`,
    `locking: ${FINDING_LOCKING}`
  ],
  "3": [
    `passed -> promote: ${CLAIMS.oneWriter.claim}`,
    `passed -> promote: ${CLAIMS.readersAndWriter.claim}`,
    `passed -> promote: ${CLAIMS.busyHandler.claim}`,
    `failed -> reject: ${CLAIMS.fiveSeconds.claim}`,
    "verified claims (3):",
    `  - ${withSource(CLAIMS.oneWriter)}`,
    `  - ${withSource(CLAIMS.readersAndWriter)}`,
    `  - ${withSource(CLAIMS.busyHandler)}`
  ],
  "4": ["claims: 3 verified, 1 rejected", "review: rita done", "brief: wes done", "status: completed", `brief: ${BRIEF}`]
};

for (const [step, expected] of Object.entries(EXPECTED)) {
  test(`checkpoint ${step} prints its Checkpoint`, async (t) => {
    const log = t.mock.method(console, "log", () => {});
    await main(step);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), expected);
  });
}

test("an unknown step names the steps there are", async () => {
  await assert.rejects(main("9"), /No tutorial step 9; the steps are 1, 2, 3, 4\./);
});
