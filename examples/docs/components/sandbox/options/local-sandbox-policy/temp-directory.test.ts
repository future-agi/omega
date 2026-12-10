// tempDirectory (default "private"): two sandboxes writing the same temp name each read back their own
// file, the directory is outside the root, and dispose() deletes it. With tempDirectory: "shared", a would
// read "from b". Where Linux withholds the directory, the example stops with the reason before writing.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING, SandboxTempDirectory } from "@omega/core";
import { main } from "./temp-directory.ts";

/** The repository's .omega/tmp, which git ignores: the test makes its scratch there. */
const SCRATCH_BASE = fileURLToPath(new URL("../../../../../../.omega/tmp/", import.meta.url));

/**
 * True on a Linux host whose user has no runtime directory (/run/user/<uid>): there a command without
 * XDG_RUNTIME_DIR keeps the host's temp variables, and the example's sandboxes use the minimal
 * environment, which never carries one. Asked through the same SandboxTempDirectory the sandboxes use.
 */
async function privateDirectoryWithheld(parent: string): Promise<boolean> {
  const probe = new SandboxTempDirectory({ mode: "private", parent });
  await probe.applyTo({}, []);
  await probe.release();
  return probe.describe().withheld !== undefined;
}

test("each sandbox reads back its own temp file, and dispose deletes the directory", async (t) => {
  // The host's TMPDIR names a scratch directory for the run, made in the repository's .omega/tmp rather
  // than in the OS temp directory. On macOS and Linux, where os.tmpdir() reads TMPDIR, the example's
  // roots and private directories are made there, and so would be anything a command wrote to $TMPDIR
  // without one, so the test creates nothing in the developer's temp directory.
  await mkdir(SCRATCH_BASE, { recursive: true });
  const scratch = await mkdtemp(join(SCRATCH_BASE, "omega-temp-example-"));
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    t.mock.method(console, "log", () => {});
    if (await privateDirectoryWithheld(scratch)) {
      // Linux without a per-user runtime directory: the example stops at inspectCommand, with the reason.
      await assert.rejects(main(), { message: SANDBOX_TEMP_RUNTIME_DIRECTORY_WARNING });
    } else {
      assert.deepEqual(await main(), [
        'a reads "from a", b reads "from b"',
        "a's TMPDIR: omega-tmp-…, inside its root: false",
        "after dispose: deleted"
      ]);
    }
    // Either way the example leaves nothing in TMPDIR: no draft.txt, no directory, no root.
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    await rm(scratch, { recursive: true, force: true });
  }
});
