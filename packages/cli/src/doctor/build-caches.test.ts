import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkBuildCaches } from "./build-caches.js";
import { runDoctorCommand } from "./doctor-command.js";

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-doctor-builds-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("omega doctor and the build caches of chats", () => {
  it("names the folder and how much is in it, and nothing that a link leads to", async () => {
    const folder = path.join(root, "omega", "builds");
    const env = {
      XDG_CACHE_HOME: root,
      OMEGA_HOME: path.join(root, "home"),
      PATH: "",
      OMEGA_DOCTOR_BROWSER_PROBE: "off",
    };
    expect(checkBuildCaches(env)).toBeUndefined();
    mkdirSync(path.join(folder, "one-0123456789abcdef", "go"), { recursive: true });
    mkdirSync(path.join(folder, "two-0123456789abcdef"));
    writeFileSync(path.join(folder, "one-0123456789abcdef", "go", "a"), Buffer.alloc(3_000_000, 1));
    writeFileSync(path.join(root, "big"), Buffer.alloc(9_000_000, 1));
    symlinkSync(path.join(root, "big"), path.join(folder, "two-0123456789abcdef", "big"));
    const row = checkBuildCaches(env);
    expect(row).toMatchObject({ id: "build-caches", status: "ok" });
    expect(row?.measured).toMatch(new RegExp(`^[34] MB of 2 projects in ${folder}$`, "u"));
    expect(checkBuildCaches(env, -1)?.measured).toMatch(/^more than /u);
    const lines: string[] = [];
    await runDoctorCommand([], {
      env,
      workspace: root,
      stdout: { write: (text: string) => lines.push(text) > 0 },
    });
    expect(lines.join("")).toContain(`build caches · ${row?.measured}`);
  });
});
