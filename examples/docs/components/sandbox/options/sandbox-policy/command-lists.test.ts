// The lists: the allowlist admits node and git by base name and refuses bash; rm is on both lists
// and the denylist wins; a glob covers mkfs.ext4.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./command-lists.ts";

test("the allowlist and denylist match the program, and the denylist wins", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "node --version           allowed",
    "/usr/bin/git status      allowed",
    "bash -lc node --version  Sandbox command is not in commandAllowlist: bash",
    "/bin/rm notes.txt        Sandbox command is denied by policy: /bin/rm",
    "mkfs.ext4 /dev/sdb       Sandbox command is denied by policy: mkfs.ext4"
  ]);
});
