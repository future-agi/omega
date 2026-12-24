import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

let dir = "";
const savedPath = process.env.PATH;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-no-bash-")));
});
afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("a shell command where bash is not installed", () => {
  it("says that bash is missing and how to get it, after the text of Node", async () => {
    process.env.PATH = dir; // an empty folder: no bash, as on Alpine
    const result = await new LocalSandbox(dir).run({ command: "bash", args: ["-lc", "true"] });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/^spawn bash ENOENT: bash is not installed, .*apk add bash/);
  });

  it("leaves another missing program as it was", async () => {
    process.env.PATH = dir;
    const result = await new LocalSandbox(dir).run({ command: "no-such-program", args: [] });
    expect(result.stderr).toBe("spawn no-such-program ENOENT");
  });
});
