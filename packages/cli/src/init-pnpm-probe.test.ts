import type { spawnSync, SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probePnpmVersion } from "./init-wording.js";

// The cli's vitest setup answers the probe for every other test; this file tests the real one.
vi.unmock("./init-wording.js");

// The pnpm probe runs only through the spawn a test hands it. The real spawnSync throws here, so a probe that ignores
// its spawn fails loudly instead of running this machine's pnpm.
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawnSync: () => {
    throw new Error("the pnpm probe ran the real spawnSync");
  }
}));

type Probe = (spawn?: typeof spawnSync, platform?: NodeJS.Platform) => string | null | undefined;
const probe = probePnpmVersion as Probe;

type Call = { readonly command: string; readonly args: readonly string[]; readonly options: SpawnSyncOptionsWithStringEncoding };
type Reply = { readonly status: number | null; readonly stdout: string; readonly signal?: NodeJS.Signals | null; readonly error?: Error };

function fake(reply: Reply): { readonly spawn: typeof spawnSync; readonly calls: Call[] } {
  const calls: Call[] = [];
  const spawn = (command: string, args: readonly string[], options: SpawnSyncOptionsWithStringEncoding) => {
    calls.push({ command, args, options });
    return { pid: 0, output: [null, reply.stdout, ""], stderr: "", signal: null, ...reply };
  };
  return { calls, spawn: spawn as unknown as typeof spawnSync };
}

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`spawnSync pnpm ${code}`), { code });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("probePnpmVersion spawn options (no network, outside any project)", () => {
  it("asks `pnpm --version` in the temp folder with Corepack's network and latest-version fallback off", () => {
    vi.stubEnv("COREPACK_ENABLE_NETWORK", "1");
    vi.stubEnv("COREPACK_DEFAULT_TO_LATEST", "1");
    const run = fake({ status: 0, stdout: "10.12.1\n" });
    expect(probe(run.spawn, "linux")).toBe("10.12.1");
    expect(run.calls).toHaveLength(1);
    const [call] = run.calls;
    expect(call?.command).toBe("pnpm");
    expect(call?.args).toEqual(["--version"]);
    expect(call?.options).toMatchObject({ cwd: tmpdir(), encoding: "utf8", timeout: 5000, shell: false, stdio: ["ignore", "pipe", "ignore"] });
    expect(call?.options.env).toMatchObject({ COREPACK_ENABLE_NETWORK: "0", COREPACK_DEFAULT_TO_LATEST: "0" });
    // The rest of the user's environment is kept, so the same pnpm is found on PATH.
    expect(call?.options.env?.PATH).toBe(process.env.PATH);
  });

  it("goes through the shell only on Windows, with the same no-network environment", () => {
    const run = fake({ status: 0, stdout: "10.12.1\r\n" });
    expect(probe(run.spawn, "win32")).toBe("10.12.1");
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]?.options).toMatchObject({ cwd: tmpdir(), encoding: "utf8", timeout: 5000, shell: true, stdio: ["ignore", "pipe", "ignore"] });
    expect(run.calls[0]?.options.env).toMatchObject({ COREPACK_ENABLE_NETWORK: "0", COREPACK_DEFAULT_TO_LATEST: "0" });
  });
  it("answers undefined without spawning when the temp folder does not exist", () => {
    // Computed before stubbing: a temp folder name that does not exist.
    const missing = path.join(tmpdir(), `omega-no-such-tmp-${process.pid}`);
    // os.tmpdir() reads TMPDIR, then TMP and TEMP on POSIX; TEMP, then TMP on Windows.
    vi.stubEnv("TMPDIR", missing);
    vi.stubEnv("TMP", missing);
    vi.stubEnv("TEMP", missing);
    expect(tmpdir()).toBe(missing);
    // A missing temp folder would make spawn fail with ENOENT and read as "no pnpm"; it says nothing about pnpm.
    const run = fake({ status: 0, stdout: "10.12.1\n" });
    expect(probe(run.spawn, "linux")).toBe(undefined);
    expect(probe(run.spawn, "win32")).toBe(undefined);
    expect(run.calls).toHaveLength(0);
  });
});

describe("probePnpmVersion outcomes: a version, null (no pnpm) or undefined (could not tell)", () => {
  const cases: ReadonlyArray<readonly [string, NodeJS.Platform, Reply, string | null | undefined]> = [
    ["ENOENT", "linux", { status: null, stdout: "", error: errno("ENOENT") }, null],
    ["ENOENT on Windows", "win32", { status: null, stdout: "", error: errno("ENOENT") }, null],
    ["a non-zero exit", "linux", { status: 1, stdout: "" }, undefined],
    ["a non-zero exit with output", "linux", { status: 1, stdout: "10.12.1\n" }, undefined],
    ["cmd.exe's missing command (9009, empty stdout)", "win32", { status: 9009, stdout: "" }, null],
    ["a non-zero exit with blank stdout on Windows", "win32", { status: 1, stdout: "  \r\n" }, null],
    ["a non-zero exit with output on Windows", "win32", { status: 1, stdout: "Usage Error: network access disabled\r\n" }, undefined],
    ["a timeout", "linux", { status: null, stdout: "", signal: "SIGTERM", error: errno("ETIMEDOUT") }, undefined],
    ["a timeout on Windows", "win32", { status: null, stdout: "", signal: "SIGTERM", error: errno("ETIMEDOUT") }, undefined],
    ["10.12.1", "linux", { status: 0, stdout: "10.12.1\n" }, "10.12.1"],
    ["a prerelease", "linux", { status: 0, stdout: "11.0.0-rc.1\n" }, "11.0.0-rc.1"],
    ["non-version output", "linux", { status: 0, stdout: "! Corepack is about to download pnpm\n10.12.1\n" }, undefined],
    ["empty output", "linux", { status: 0, stdout: "" }, undefined]
  ];
  it.each(cases)("%s (%s)", (_label, platform, reply, expected) => {
    const run = fake(reply);
    expect(probe(run.spawn, platform)).toBe(expected);
    expect(run.calls).toHaveLength(1);
  });
});
