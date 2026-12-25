import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileCacheFolder, makeCompileCache } from "../compile-cache-folder.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

/** A command that writes to the files it gets as hex, so that no rule can read their names in the command line. */
const WRITER = `
const { writeFileSync } = require("node:fs");
for (const hex of process.argv.slice(2)) {
  try { writeFileSync(Buffer.from(hex, "hex").toString(), "changed"); } catch (error) { console.log(error.code); }
}
`;

let root: string;
let workspace: string;
let settings: string;
let cached: string;
let added: string;

beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-compile-cache-sandbox-"));
  workspace = path.join(root, "project");
  const home = path.join(root, "omega-home");
  for (const folder of [workspace, home]) mkdirSync(folder, { mode: 0o700 });
  vi.stubEnv("OMEGA_HOME", home);
  settings = path.join(home, "config.json");
  writeFileSync(settings, "{}");
  makeCompileCache({ OMEGA_HOME: home });
  const found = compileCacheFolder({ OMEGA_HOME: home }, "1.2.3", true);
  if (found.state !== "ready") throw new Error("no cache folder to test with");
  cached = path.join(found.folder, "node", "file");
  added = path.join(found.folder, "node", "added");
  mkdirSync(path.dirname(cached), { mode: 0o700 });
  writeFileSync(cached, "code");
  writeFileSync(path.join(workspace, "write.cjs"), WRITER);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const confines = (): boolean =>
  new LocalSandbox(chatSandboxPolicy(tmpdir())).describeConfinement().shell.writeConfinement ===
  "enforced";

describe.skipIf(process.platform === "win32")("the tools of a chat and the compile cache", () => {
  it("the file tools refuse it, the same as Omega's settings", async () => {
    const sandbox = new LocalSandbox(chatSandboxPolicy(workspace));
    for (const file of [settings, cached, added])
      await expect(sandbox.writeFile(file, "changed")).rejects.toThrow();
    expect([readFileSync(settings, "utf8"), readFileSync(cached, "utf8")]).toEqual(["{}", "code"]);
    expect(existsSync(added)).toBe(false);
  });

  it.skipIf(!confines())(
    "cannot write it where the kernel confines the shell, the same as Omega's settings",
    async () => {
      const sandbox = new LocalSandbox(chatSandboxPolicy(workspace));
      const targets = [settings, cached, added].map((file) => Buffer.from(file).toString("hex"));
      const result = await sandbox.run({
        command: process.execPath,
        args: ["write.cjs", ...targets],
      });
      expect(result.stdout.trim().split("\n")).toHaveLength(3);
      expect([readFileSync(settings, "utf8"), readFileSync(cached, "utf8")]).toEqual([
        "{}",
        "code",
      ]);
      expect(existsSync(added)).toBe(false);
    },
  );
});
