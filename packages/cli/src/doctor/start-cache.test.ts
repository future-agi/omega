import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cliVersion } from "../cli-version.js";
import { compileCacheFolder, makeCompileCache } from "../compile-cache-folder.js";
import { runDoctorCommand } from "./doctor-command.js";

let root: string;
let home: string;
beforeEach(() => {
  root = mkdtempSync(path.join(realpathSync(tmpdir()), "omega-doctor-start-cache-"));
  home = path.join(root, "home");
  mkdirSync(home, { mode: 0o700 });
  makeCompileCache({ OMEGA_HOME: home });
  compileCacheFolder({ OMEGA_HOME: home }, cliVersion(), true);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function row(): Promise<string | undefined> {
  let out = "";
  await runDoctorCommand([], {
    env: { OMEGA_HOME: home, PATH: "", OMEGA_DOCTOR_BROWSER_PROBE: "off" },
    workspace: root,
    stdout: { write: (text: string) => ((out += text), true) },
  });
  return out
    .split("\n")
    .find((line) => line.includes("start cache ·"))
    ?.trim();
}

describe.skipIf(process.platform === "win32")(
  "omega doctor and the compile cache of the chat start",
  () => {
    it("says nothing while the cache is in order", async () => {
      expect(await row()).toBeUndefined();
    });

    it("names the folder and the reason when a start does not use it, and how to get it back", async () => {
      chmodSync(path.join(home, "compile-cache"), 0o777);
      expect(await row()).toBe(
        "▲ start cache · not used, so a chat opens slower: $OMEGA_HOME/compile-cache: other users can open or change it · fix: delete $OMEGA_HOME/compile-cache; the next chat makes it again",
      );
    });

    it("does not warn about a home folder that is reached through a link", async () => {
      renameSync(home, path.join(root, "moved"));
      symlinkSync(path.join(root, "moved"), home);
      expect(await row()).toBe(
        "✓ start cache · not used, so a chat opens slower: $OMEGA_HOME: a part of its path is a link",
      );
    });
  },
);
