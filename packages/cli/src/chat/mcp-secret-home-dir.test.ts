import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addMcpServer } from "../mcp-command.js";
import { connectHomeDir } from "../connect/store.js";
import { getMcpSecret, mcpSecretsPath, setMcpSecret } from "./mcp-secrets.js";
import { PrivateFileUnsafePathError } from "./private-file-write.js";

// Deterministically substitute the home at the real filesystem call boundary.
// All operations still use real inodes; hooks are one-shot and disabled during cleanup.
const substitution = vi.hoisted(() => ({
  home: "",
  hits: 0,
  afterStat: undefined as (() => void) | undefined,
  beforeChmod: undefined as (() => void) | undefined
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: new Proxy(actual.lstatSync, {
      apply(target, receiver, args) {
        const result = Reflect.apply(target, receiver, args);
        if (args[0] === substitution.home && substitution.afterStat !== undefined) {
          const inject = substitution.afterStat;
          substitution.afterStat = undefined;
          substitution.hits += 1;
          inject();
        }
        return result;
      }
    }),
    fchmodSync: new Proxy(actual.fchmodSync, {
      apply(target, receiver, args) {
        if (substitution.beforeChmod !== undefined && actual.fstatSync(args[0]).isDirectory()) {
          const inject = substitution.beforeChmod;
          substitution.beforeChmod = undefined;
          substitution.hits += 1;
          inject();
        }
        return Reflect.apply(target, receiver, args);
      }
    })
  };
});

describe.skipIf(process.platform === "win32")("MCP secret home directory", () => {
  const originalEnv = process.env;
  let root: string;
  let env: NodeJS.ProcessEnv;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-mcp-secret-home-"));
    // Isolate the real config and secrets stores from inherited credentials and profiles.
    env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default" };
    process.env = env;
    substitution.home = connectHomeDir(env);
    substitution.hits = 0;
    substitution.afterStat = undefined;
    substitution.beforeChmod = undefined;
  });

  afterEach(() => {
    substitution.afterStat = undefined;
    substitution.beforeChmod = undefined;
    process.env = originalEnv;
    rmSync(root, { recursive: true, force: true });
  });

  it("MCP-HOME-1: saves a secret after mcp add creates the config home", () => {
    addMcpServer({ name: "a", command: "never-spawned" }, "user", { cwd: root, env });
    setMcpSecret("TOKEN", "v", env);
    expect(getMcpSecret("TOKEN", env)).toBe("v");
    expect(statSync(connectHomeDir(env)).mode & 0o7777).toBe(0o700);
    expect(statSync(mcpSecretsPath(env)).mode & 0o7777).toBe(0o600);
  });

  it("MCP-HOME-2: tightens an existing owned 0755 home on writes and reads", () => {
    const home = connectHomeDir(env);
    mkdirSync(home, { mode: 0o755 });
    chmodSync(home, 0o755);
    setMcpSecret("TOKEN", "v", env);
    expect(statSync(home).mode & 0o7777).toBe(0o700);
    chmodSync(home, 0o755);
    expect(getMcpSecret("TOKEN", env)).toBe("v");
    expect(statSync(home).mode & 0o7777).toBe(0o700);
    expect(statSync(mcpSecretsPath(env)).mode & 0o7777).toBe(0o600);
  });

  it("MCP-HOME-3: refuses a symlink home without writing to its target", () => {
    const target = path.join(root, "target");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, connectHomeDir(env), "dir");
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    expect(readdirSync(target)).toEqual([]);
    expect(statSync(target).mode & 0o7777).toBe(0o700);
  });

  it("MCP-HOME-4: refuses reads and writes of an existing 0644 secrets file", () => {
    mkdirSync(connectHomeDir(env), { mode: 0o700 });
    const file = mcpSecretsPath(env);
    writeFileSync(file, "{}", { mode: 0o644 });
    chmodSync(file, 0o644);
    const before = statSync(file);
    expect(() => getMcpSecret("TOKEN", env)).toThrow(PrivateFileUnsafePathError);
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    const after = statSync(file);
    expect(after.mode & 0o7777).toBe(0o644);
    expect(after.ino).toBe(before.ino);
    expect(after.dev).toBe(before.dev);
    expect(after.size).toBe(before.size);
  });

  it("MCP-HOME-5: creates an absent home with mode 0700", () => {
    expect(existsSync(connectHomeDir(env))).toBe(false);
    setMcpSecret("TOKEN", "v", env);
    expect(getMcpSecret("TOKEN", env)).toBe("v");
    expect(statSync(connectHomeDir(env)).mode & 0o7777).toBe(0o700);
    expect(statSync(mcpSecretsPath(env)).mode & 0o7777).toBe(0o600);
  });

  function looseHomeAndTarget(): { home: string; target: string; moved: string } {
    const home = connectHomeDir(env);
    const target = path.join(root, "target");
    const moved = path.join(root, "moved-home");
    for (const directory of [home, target]) {
      mkdirSync(directory, { mode: 0o755 });
      chmodSync(directory, 0o755);
    }
    return { home, target, moved };
  }

  it("MCP-HOME-6: refuses a symlink substituted after lstat without chmod of its target", () => {
    const { home, target, moved } = looseHomeAndTarget();
    substitution.afterStat = () => {
      renameSync(home, moved);
      symlinkSync(target, home, "dir");
    };
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    expect(substitution.hits).toBe(1);
    expect(statSync(target).mode & 0o7777).toBe(0o755);
    expect(statSync(moved).mode & 0o7777).toBe(0o755);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
  });

  it("MCP-HOME-7: refuses a different owned inode substituted before open without chmod", () => {
    const { home, target, moved } = looseHomeAndTarget();
    substitution.afterStat = () => {
      renameSync(home, moved);
      renameSync(target, home);
    };
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    expect(substitution.hits).toBe(1);
    expect(statSync(home).mode & 0o7777).toBe(0o755);
    expect(statSync(moved).mode & 0o7777).toBe(0o755);
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
  });

  it("MCP-HOME-8: descriptor repair never follows a symlink substituted just before fchmod", () => {
    const { home, target, moved } = looseHomeAndTarget();
    substitution.beforeChmod = () => {
      renameSync(home, moved);
      symlinkSync(target, home, "dir");
    };
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    expect(substitution.hits).toBe(1);
    expect(statSync(target).mode & 0o7777).toBe(0o755);
    expect(statSync(moved).mode & 0o7777).toBe(0o700);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
  });

  it("MCP-HOME-9: revalidates inode identity after repair before using a replacement private home", () => {
    const { home, target, moved } = looseHomeAndTarget();
    chmodSync(target, 0o700);
    substitution.beforeChmod = () => {
      renameSync(home, moved);
      renameSync(target, home);
    };
    expect(() => setMcpSecret("TOKEN", "v", env)).toThrow(PrivateFileUnsafePathError);
    expect(substitution.hits).toBe(1);
    expect(statSync(home).mode & 0o7777).toBe(0o700);
    expect(statSync(moved).mode & 0o7777).toBe(0o700);
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(moved)).toEqual([]);
  });
});
