// A new user runs the keyless get-started examples and sees only what the example prints: the replay they run on
// is an offline replay, not a test's stand-in, so Omega prints no stand-in warning for it.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const STAND_IN_CODE = "OMEGA_MODEL_FETCH_TEST_STAND_IN";
const KEYLESS = ["hello-no-key.ts", "read-result-no-key.ts", "first-real-model-no-key.ts"];
const root = fileURLToPath(new URL("../../../", import.meta.url));

for (const script of KEYLESS) {
  test(`${script} prints no ${STAND_IN_CODE} warning on stderr`, async () => {
    const home = mkdtempSync(join(tmpdir(), "omega-keyless-"));
    try {
      // A new user's environment: no key, no NODE_OPTIONS, and warnings left on.
      const env = { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_NO_UPDATE_CHECK: "1" };
      const run = await promisify(execFile)(process.execPath, ["--import", "tsx", fileURLToPath(new URL(script, import.meta.url))], { cwd: root, env, timeout: 90_000 });
      assert.ok(run.stdout.length > 0, "the example prints its result on stdout");
      assert.doesNotMatch(run.stderr, new RegExp(STAND_IN_CODE));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
