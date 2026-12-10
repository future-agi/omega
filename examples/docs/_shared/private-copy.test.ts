// privateCopy leaves nothing group- or world-writable even when the process umask is 002.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { privateCopy } from "./private-copy.ts";

test("privateCopy makes directories 0700 and files 0600 under umask 002", async () => {
  const previous = process.umask(0o002);
  try {
    const source = await mkdtemp(join(tmpdir(), "omega-docs-private-src-"));
    await mkdir(join(source, "run"));
    await writeFile(join(source, "run", "results.json"), "{}");
    await chmod(join(source, "run"), 0o775);
    await chmod(join(source, "run", "results.json"), 0o664);
    const copy = await privateCopy(pathToFileURL(`${source}/`));
    assert.ok(copy.endsWith("/"), "a trailing slash is kept");
    assert.equal((await stat(copy)).mode & 0o777, 0o700);
    assert.equal((await stat(join(copy, "run"))).mode & 0o777, 0o700);
    assert.equal((await stat(join(copy, "run", "results.json"))).mode & 0o777, 0o600);
    assert.equal((await stat(join(source, "run", "results.json"))).mode & 0o777, 0o664, "the source is left as it was");
  } finally {
    process.umask(previous);
  }
});
