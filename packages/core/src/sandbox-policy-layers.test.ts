/**
 * `policyLayers` against the host: a program that a command starts tries each thing for real, and what it could do must be what
 * the report says. The command line names none of it, so the text guard has nothing to refuse.
 */
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";

const TRY = `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const [what, at] = JSON.parse(fs.readFileSync("job.json", "utf8"));
try {
  if (what === "read") console.log("got " + fs.readFileSync(at, "utf8"));
  if (what === "write") { fs.writeFileSync(at, "changed"); console.log("wrote"); }
  if (what === "replace") { fs.rmSync(at); fs.writeFileSync(at, "replaced"); console.log("wrote"); }
  if (what === "remove") { fs.rmSync(at); console.log("done"); }
  if (what === "rename") { fs.renameSync(at, "moved"); console.log("done"); }
  if (what === "rename over") { fs.writeFileSync("other", "new"); fs.renameSync("other", at); console.log("done"); }
  if (what === "start") console.log(spawnSync(at, ["--version"]).error ? "refused" : "started");
} catch { console.log("refused"); }
`;

let home = "";
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("policyLayers says what a started program can do on this host", () => {
  it.each(["auto", "off"] as const)(
    "confineShell %s",
    async (confineShell) => {
      // Below the real home: a mount namespace has a /tmp of its own, and Seatbelt's scratch space is not where a home is.
      home = await realpath(await mkdtemp(path.join(homedir(), ".omega-layers-")));
      vi.stubEnv("HOME", home);
      await mkdir(path.join(home, ".aws"));
      await writeFile(path.join(home, ".aws", "credentials"), "store");
      const root = path.join(home, "ws");
      for (const folder of [".ssh", ".git"])
        await mkdir(path.join(root, folder), { recursive: true });
      await writeFile(path.join(root, ".ssh", "key"), "secret");
      await writeFile(path.join(root, ".git", "config"), "before");
      await writeFile(path.join(root, "settings"), "target");
      await symlink("settings", path.join(root, ".env"));
      await mkdir(path.join(root, "pkg", ".git"), { recursive: true });
      await writeFile(path.join(root, "pkg", ".git", "config"), "before");
      await writeFile(path.join(root, "try.cjs"), TRY);
      await writeFile(path.join(root, "sudo"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const sandbox = new LocalSandbox({
        mode: "local",
        root,
        confineShell,
        commandDenylist: ["sudo"],
        antiLeak: { forbiddenPaths: [".git", ".ssh", ".env"] },
      });
      const attempt = async (what: string, at: string): Promise<string> => {
        await writeFile(path.join(root, "job.json"), JSON.stringify([what, at]));
        try {
          return (
            await sandbox.run({ command: process.execPath, args: ["try.cjs"] })
          ).stdout.trim();
        } catch (error) {
          return String(error);
        }
      };
      const { policyLayers } = sandbox.describeConfinement().shell;

      expect(await attempt("read", ".ssh/key")).toBe(
        policyLayers.secretReads === "kernel" ? "refused" : "got secret",
      );
      // A hidden folder of stores is an empty one.
      expect(await attempt("read", path.join(home, ".aws", "credentials"))).toBe(
        policyLayers.homeStoreReads === "kernel" ? "refused" : "got store",
      );
      const wrote = await attempt("write", ".git/config");
      const after = await readFile(path.join(root, ".git", "config"), "utf8");
      if (policyLayers.protectedWrites === "found-after-command") {
        expect(wrote).toContain("detected command mutation of protected path: .git");
        expect(after).toBe("changed");
      } else {
        expect([wrote, after]).toEqual(["refused", "before"]);
      }
      if (policyLayers.protectedWrites !== "kernel") {
        // A mount holds the file behind a link, not the link.
        expect(await attempt("replace", ".env")).toContain(
          "detected command mutation of protected path: .env",
        );
        expect(await readFile(path.join(root, ".env"), "utf8")).toBe("replaced");
        await rm(path.join(root, ".env"));
        await symlink("settings", path.join(root, ".env"));
      }
      // The policy's paths are meant from the workspace root.
      expect(await attempt("write", "pkg/.git/config")).toBe("wrote");
      // The kernel's rule goes by the name of the program, wherever it is.
      expect(await attempt("start", path.join(root, "sudo"))).toBe(
        policyLayers.deniedPrograms === "kernel" ? "refused" : "started",
      );
    },
    60_000,
  );

  it("a protected path that is a link", async () => {
    const got: Record<string, string> = {};
    let kernel = false;
    for (const target of ["inside", "outside"]) {
      for (const way of ["remove", "replace", "rename", "rename over"]) {
        home = await realpath(await mkdtemp(path.join(homedir(), ".omega-layers-")));
        vi.stubEnv("HOME", home);
        const root = path.join(home, "ws");
        await mkdir(root);
        const file = path.join(target === "inside" ? root : home, "settings");
        await writeFile(file, "target");
        await symlink(file, path.join(root, ".env"));
        await writeFile(path.join(root, "try.cjs"), TRY);
        await writeFile(path.join(root, "job.json"), JSON.stringify([way, ".env"]));
        const sandbox = new LocalSandbox({
          mode: "local",
          root,
          confineShell: "auto",
          antiLeak: { forbiddenPaths: [".git", ".ssh", ".env"] },
        });
        const { protectedWrites } = sandbox.describeConfinement().shell.policyLayers;
        kernel = protectedWrites === "kernel";
        const said = await sandbox.run({ command: process.execPath, args: ["try.cjs"] }).then(
          (result) => result.stdout.trim(),
          (error: unknown) =>
            String(error).includes("detected command mutation of protected path: .env")
              ? "found after the command"
              : String(error),
        );
        const link = await lstat(path.join(root, ".env")).then(
          (at) => at.isSymbolicLink(),
          () => false,
        );
        expect(await readFile(file, "utf8")).toBe("target");
        got[`${way}, target ${target}`] = `${said}, ${link ? "still the link" : "not the link"}`;
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      }
    }
    // One comparison of the whole table, so that a red run says what each way did.
    const all = kernel ? "refused, still the link" : "found after the command, not the link";
    expect(got).toEqual(Object.fromEntries(Object.keys(got).map((key) => [key, all])));
  }, 120_000);
});
