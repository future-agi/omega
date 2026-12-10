// root: paths inside it work; an absolute path elsewhere, a `..` and a symlink out are refused, and
// so is a working directory outside it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./root.ts";

test("the root confines file paths and the working directory, through symlinks too", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "write src/app.ts: ok",
    "read /etc/hosts: Sandbox path escapes root: /etc/hosts",
    "write ../x.txt: Sandbox path escapes root: ../x.txt",
    "write shortcut/x.txt: Sandbox path escapes root through symlink: shortcut/x.txt",
    "run ls in ..: Sandbox path escapes root: ..",
    "run ls in src: ok"
  ]);
});
