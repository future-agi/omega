import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { laneSandbox } from "../society/member-copies-runtime.js";
import { buildCachesFolder, buildCachesOfProject, projectOfCopy } from "./build-caches.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const FIELD = Symbol.for("omega.sandbox.build-caches");
let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-build-places-")));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

function copyOf(project: string, name: string): string {
  const copy = path.join(base, name),
    entry = path.join(project, ".git", "worktrees", name);
  mkdirSync(copy, { recursive: true });
  mkdirSync(entry, { recursive: true });
  writeFileSync(path.join(copy, ".git"), `gitdir: ${entry}\n`);
  writeFileSync(path.join(entry, "gitdir"), `${copy}/.git\n`);
  return copy;
}

describe("the folder for a project's build caches", () => {
  it("is in the account's cache folder, and never in Omega's own, which no command may enter", () => {
    expect(buildCachesFolder({})).toBe(path.join(homedir(), ".cache", "omega", "builds"));
    expect(buildCachesFolder({ XDG_CACHE_HOME: "/x" })).toBe("/x/omega/builds");
    expect(buildCachesFolder({ XDG_CACHE_HOME: "x" })).toBe(
      path.join(homedir(), ".cache", "omega", "builds"),
    );
  });

  it("is another one for each project, with the project's name", () => {
    const [one, two] = ["a/my app", "b/my app"].map((name) =>
      buildCachesOfProject(path.join(base, name), {}),
    );
    expect(path.basename(one ?? "")).toMatch(/^my-app-[0-9a-f]{16}$/u);
    expect(one).not.toBe(two);
    expect(buildCachesOfProject(path.join(base, "a/my app"), {})).toBe(one);
  });

  it("is the project's for a working copy that git made of it, and for no other folder that says so", () => {
    const project = path.join(base, "app");
    mkdirSync(path.join(project, ".git"), { recursive: true });
    const copy = copyOf(project, "copy");
    expect(projectOfCopy(copy)).toBe(project);
    expect(buildCachesOfProject(copy, {})).toBe(buildCachesOfProject(project, {}));
    const stranger = path.join(base, "stranger");
    mkdirSync(stranger);
    writeFileSync(
      path.join(stranger, ".git"),
      `gitdir: ${path.join(project, ".git", "worktrees", "copy")}\n`,
    );
    expect(projectOfCopy(stranger)).toBe(stranger);
  });

  it.skipIf(process.platform === "win32")("does not wait for a pipe that is called .git", () => {
    spawnSync("mkfifo", [path.join(base, ".git")]);
    expect(projectOfCopy(base)).toBe(base);
  });

  it("is not named where it would lie in the project", () => {
    expect(buildCachesOfProject(homedir(), {})).toBeUndefined();
    expect(
      buildCachesOfProject(base, { XDG_CACHE_HOME: path.join(base, "cache") }),
    ).toBeUndefined();
    expect(buildCachesOfProject("/", {})).toBeUndefined();
  });

  it("is what the commands of a chat get, also in a copy of the project that Omega made", () => {
    vi.stubEnv("XDG_CACHE_HOME", "/somewhere/cache");
    const project = "/somewhere/project",
      directory = buildCachesOfProject(project);
    expect(directory).toMatch(/^\/somewhere\/cache\/omega\/builds\/project-/u);
    expect(Reflect.get(chatSandboxPolicy(project), FIELD)).toEqual({ directory });
    expect(Reflect.get(chatSandboxPolicy(base, { cachesOf: project }), FIELD)).toEqual({
      directory,
    });
    expect(Reflect.has(chatSandboxPolicy(project, { containerFullAccess: true }), FIELD)).toBe(
      false,
    );
  });

  it("is the project's for the copies that Omega's helpers work in", async () => {
    // Not in a folder for temporary files.
    const cache = realpathSync(
      mkdtempSync(path.join(import.meta.dirname, "..", "..", "node_modules", ".omega-caches-")),
    );
    vi.stubEnv("XDG_CACHE_HOME", cache);
    const copy = path.join(base, "copy");
    mkdirSync(copy);
    const sandbox = laneSandbox("s", copy, "/somewhere/project");
    try {
      if (sandbox.describeConfinement().shell.writeConfinement !== "enforced") return;
      const line = 'mkdir -p "$GOCACHE" && echo a > "$GOCACHE/a" && echo "$GOCACHE"';
      // Without a folder for sockets a command may get no temp directory of its own (sandbox-temp-directory.ts).
      const env = { XDG_RUNTIME_DIR: cache };
      const { stdout } = await sandbox.run({ command: "/bin/sh", args: ["-c", line], env });
      expect(stdout.trim()).toBe(
        path.join(buildCachesOfProject("/somewhere/project") ?? "", "go-build"),
      );
    } finally {
      await sandbox.dispose();
      rmSync(cache, { recursive: true });
    }
  });

  it("is none where it would be in a folder for temporary files, or the project is: these caches go with the chat", () => {
    vi.stubEnv("XDG_CACHE_HOME", "/somewhere/cache");
    expect(Reflect.get(chatSandboxPolicy(base), FIELD)).toEqual({});
    vi.stubEnv("XDG_CACHE_HOME", path.join(base, "not", "there", "yet"));
    expect(Reflect.get(chatSandboxPolicy("/somewhere/project"), FIELD)).toEqual({});
  });
});
