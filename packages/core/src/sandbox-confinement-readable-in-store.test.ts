import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applySandboxShellConfinement,
  MACOS_SEATBELT_EXECUTABLE,
  resolveSandboxShellConfinement,
} from "./sandbox-shell-confinement.js";

// sandbox-linux-readable-in-store.test.ts holds the same test for Linux.
const LIVE = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
let home: string;
let work: string;
const at = (...parts: string[]): string => path.join(home, ...parts);
function put(...parts: string[]): void {
  mkdirSync(path.dirname(at(...parts)), { recursive: true });
  writeFileSync(at(...parts), parts.join("/"));
}

/** A program that prints which of `reads` it can read and which of `writes` it can write. */
const tryAll = (reads: readonly string[], writes: readonly string[]): string =>
  `const fs = require("node:fs"); const tries = (run) => { try { run(); return true; } catch { return false; } };
      console.log(JSON.stringify({ read: ${JSON.stringify(reads)}.map((file) => tries(() => fs.readFileSync(file))),
        wrote: ${JSON.stringify(writes)}.map((file) => tries(() => fs.writeFileSync(file, ""))) }));`;

describe.runIf(LIVE)("a readable directory inside a hidden store", () => {
  beforeEach(() => {
    home = realpathSync(mkdtempSync("/private/tmp/omega readable-"));
    work = at("work");
    mkdirSync(work);
    put(".omega", "connect.json");
    put(".omega", "tools", "mine", "server.mjs");
    put(".omega", "tools", "other", "key");
    put(".aws", "credentials");
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));
  it("is all a command can read of the store on macOS, and it cannot write there", () => {
    const mine = at(".omega", "tools", "mine");
    const run = (kernelReadableProtectedPaths: readonly string[]) => {
      const confinement = resolveSandboxShellConfinement({
        root: work,
        mode: "required",
        homeDirectory: home,
        kernelReadableProtectedPaths,
      });
      expect(confinement.active, confinement.inactiveReason).toBe(true);
      const script = tryAll(
        [
          path.join(mine, "server.mjs"),
          at(".omega", "connect.json"),
          at(".omega", "tools", "other", "key"),
          at(".aws", "credentials"),
        ],
        [
          path.join(mine, "new"),
          at(".omega", "new"),
          at(".omega", "tools", "new"),
          path.join(work, "new"),
        ],
      );
      const wrapped = applySandboxShellConfinement(confinement, process.execPath, ["-e", script]);
      const ran = spawnSync(wrapped.command, wrapped.args, {
        cwd: work,
        encoding: "utf8",
        timeout: 15_000,
      });
      expect(ran.status, ran.stderr).toBe(0);
      return JSON.parse(ran.stdout);
    };
    const wrote = [false, false, false, true];
    expect(run([])).toEqual({ read: [false, false, false, false], wrote });
    expect(run([mine])).toEqual({ read: [true, false, false, false], wrote });
  });
});
