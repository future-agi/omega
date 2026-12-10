// The upgrade pair for confined local commands: under confineShell, a command may write the root and the
// sandbox's own temp directory, no longer the host's shared temp directories. macOS's mktemp writes the
// per-user temp directory unless told otherwise, so before.ts fails there; after.ts names $TMPDIR. Off
// macOS nothing confines the shell, and both work.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const seatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

test("before.ts: a confined bare mktemp no longer writes on macOS", async () => {
  assert.equal(await before(), seatbelt ? "" : "draft");
});

test("after.ts: mktemp -p \"$TMPDIR\" writes the sandbox's own temp directory everywhere", async () => {
  assert.equal(await after(), "draft");
});
