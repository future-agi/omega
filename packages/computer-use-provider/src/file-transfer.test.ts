import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { spawnCommandRunner, type CommandOptions, type CommandResult, type CommandRunner } from "./command-runner.js";
import type { ComputerDesktop } from "./desktop.js";
import { DockerDesktop } from "./docker-desktop.js";
import { COMPUTER_FILE_TRANSFER_SCRIPT, COMPUTER_WRITE_FILE_SCRIPT, ComputerFileTransferError, DEFAULT_COMPUTER_FILE_ROOT, OMEGA_COMPUTER_MAX_FILE_BYTES } from "./file-transfer.js";
import { SandboxComputerDesktop, type SandboxExec } from "./sandbox-desktop.js";
import { isAppLookup } from "./test-desktop.test-support.js";

const CAP = OMEGA_COMPUTER_MAX_FILE_BYTES;
const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const NOT_RUNNING = "the desktop is not running; call start() first";

interface Reply { readonly code: number; readonly stdout?: Uint8Array; readonly stderr?: string }
interface Harness {
  readonly desktop: ComputerDesktop;
  readonly start: () => Promise<void>;
  /** Transfer-time runner or executor calls since `start()` returned. */
  readonly calls: () => number;
  /** The script arguments of each transfer call. */
  readonly transfers: string[][];
}
interface Make {
  readonly root?: string;
  readonly home?: string;
  /** Answers a transfer call instead of running the real script. */
  readonly reply?: (args: string[]) => Reply | undefined;
  /** Replaces the stdin the script receives, as a provider that drops or cuts stdin does. */
  readonly cutInput?: (stdin: Uint8Array) => Uint8Array;
  /** Replaces the stdout the script produced, as a runner or provider that alters output does. */
  readonly alterOutput?: (stdout: Uint8Array) => Uint8Array;
  /** Replaces the exit code the script produced, as a runner or provider that reports a wrong status does. */
  readonly alterCode?: (code: number | null) => number | null;
  /** Replaces the stderr the script produced, as a runner that adds warning lines does. */
  readonly alterStderr?: (stderr: string) => string;
  /** Returns stderr appended to stdout and an empty stderr, as a provider that merges the two streams does. */
  readonly mergeStderr?: boolean;
  /** Replaces PATH for the script (see {@link toolPath}). */
  readonly tools?: string;
  /** Sandbox desktop only: the executor runs the real script, then rejects with this error and no stderr, as a provider that loses the reply does. */
  readonly rejectAfterRun?: () => unknown;
}

function shape(options: Make, result: { code: number | null; stdout: Uint8Array; stderr: string }): { code: number | null; stdout: Uint8Array; stderr: string } {
  let { stdout, stderr } = result;
  if (options.alterOutput !== undefined) stdout = options.alterOutput(stdout);
  if (options.alterStderr !== undefined) stderr = options.alterStderr(stderr);
  if (options.alterCode !== undefined) return { code: options.alterCode(result.code), stdout, stderr };
  if (options.mergeStderr === true) { stdout = new Uint8Array(Buffer.concat([stdout, Buffer.from(stderr, "utf8")])); stderr = ""; }
  return { ...result, stdout, stderr };
}

const realTool = (name: string): string => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
const TOOLS = ["sh", "realpath", "mkdir", "mktemp", "head", "wc", "rm", "mv", "stat", "dd", "sha256sum", "cat", "tr", "chmod", "env"];
/**
 * A PATH folder holding the real tools the scripts use, minus `without`, with `stubs` written over the named tools.
 * A stub is shell text; `$REAL` is the real tool's path and `$DIR` the folder.
 */
function toolPath(options: { readonly without?: readonly string[]; readonly stubs?: Readonly<Record<string, string>> } = {}): string {
  const dir = tmp();
  for (const tool of TOOLS) {
    if (options.without?.includes(tool) === true) continue;
    const stub = options.stubs?.[tool];
    if (stub === undefined) symlinkSync(realTool(tool), join(dir, tool));
    else {
      writeFileSync(join(dir, tool), `#!/bin/sh\nREAL=${realTool(tool)}\nDIR=${dir}\n${stub}\n`, { mode: 0o755 });
    }
  }
  return dir;
}
/** Swaps the bytes at `a` and `b`; the length stays the same. */
const swapBytes = (bytes: Uint8Array, a = 2, b = 5): Uint8Array => { const copy = Uint8Array.from(bytes); [copy[a], copy[b]] = [copy[b]!, copy[a]!]; return copy; };

type Kind = "docker" | "sandbox";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "omega-ft-")); dirs.push(dir); return dir; };

function spawnReal(command: string, args: readonly string[], env: Record<string, string>, input?: Uint8Array): Promise<{ code: number | null; stdout: Uint8Array; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"], shell: false, env });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stdout: new Uint8Array(Buffer.concat(out)), stderr: err }));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input === undefined ? undefined : Buffer.from(input));
  });
}

function make(kind: Kind, options: Make = {}): Harness {
  const transfers: string[][] = [];
  let count = 0;
  let counting = false;
  const hit = (): void => { if (counting) count += 1; };
  const root = options.root ?? tmp();
  const env = { PATH: options.tools ?? process.env.PATH ?? "/usr/bin:/bin", ...(options.home !== undefined ? { HOME: options.home } : {}) };
  if (kind === "docker") {
    const runner: CommandRunner = async (argv: readonly string[], commandOptions: CommandOptions): Promise<CommandResult> => {
      const ok = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
      if (argv[1] === "run") return { ...ok, stdout: new TextEncoder().encode("a".repeat(64)) };
      if (argv.includes("test") || isAppLookup(argv)) return ok;
      hit();
      // docker exec [flags] <name> <command...>
      let index = 2;
      while (argv[index]?.startsWith("--")) index += 1;
      const rest = argv.slice(index + 1);
      const args = rest.slice(4);
      transfers.push(args);
      const reply = options.reply?.(args);
      if (reply !== undefined) return { ...ok, code: reply.code, stdout: reply.stdout ?? ok.stdout, stderr: reply.stderr ?? "" };
      const wrapped = options.tools === undefined ? rest : ["env", `PATH=${options.tools}`, ...rest];
      return shape(options, await spawnCommandRunner(wrapped, options.cutInput === undefined || commandOptions.input === undefined ? commandOptions : { ...commandOptions, input: options.cutInput(commandOptions.input) })) as CommandResult;
    };
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1, fileRoot: root });
    return { desktop, start: async () => { await desktop.start(); counting = true; }, calls: () => count, transfers };
  }
  const exec: SandboxExec = async (command, args, execOptions) => {
    if (command === "xdotool" || isAppLookup(args)) return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
    hit();
    const rest = args.slice(3);
    transfers.push([...rest]);
    const reply = options.reply?.([...rest]);
    if (reply !== undefined) return { exitCode: reply.code, stdout: reply.stdout ?? new Uint8Array(), stderr: reply.stderr ?? "" };
    const stdin = execOptions?.stdin === undefined || options.cutInput === undefined ? execOptions?.stdin : options.cutInput(execOptions.stdin);
    const result = await spawnReal(command, args, env, stdin);
    if (options.rejectAfterRun !== undefined) throw options.rejectAfterRun();
    const shaped = shape(options, result);
    return { exitCode: shaped.code ?? 255, stdout: shaped.stdout, stderr: shaped.stderr };
  };
  const desktop = new SandboxComputerDesktop({ exec, ...(options.root === undefined && options.home !== undefined ? {} : { fileRoot: root }) });
  return { desktop, start: async () => { await desktop.start(); counting = true; }, calls: () => count, transfers };
}

async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try { await promise; } catch (error) { return error instanceof ComputerFileTransferError ? error.reason : `other: ${String(error)}`; }
  return "resolved";
}
const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index);

describe.skipIf(process.platform !== "linux").each<Kind>(["docker", "sandbox"])("file transfer on the %s desktop", (kind) => {
  async function started(options: Make = {}): Promise<Harness> {
    const harness = make(kind, options);
    await harness.start();
    return harness;
  }

  it("a. round-trips all 256 byte values and an empty file, with equal bytes on disk", async () => {
    const root = tmp();
    const { desktop } = await started({ root });
    expect(await desktop.uploadFile!("all.bin", allBytes)).toEqual({ path: "all.bin", size: 256 });
    expect(Uint8Array.from(readFileSync(join(root, "all.bin")))).toEqual(allBytes);
    const down = await desktop.downloadFile!("all.bin");
    expect(down.size).toBe(256);
    expect(down.data).toEqual(allBytes);
    expect(await desktop.uploadFile!("deep/er/empty.bin", new Uint8Array())).toEqual({ path: "deep/er/empty.bin", size: 0 });
    expect(readFileSync(join(root, "deep/er/empty.bin")).length).toBe(0);
    expect((await desktop.downloadFile!("deep/er/empty.bin")).data.length).toBe(0);
    await desktop.uploadFile!("all.bin", Uint8Array.from([7]));
    expect(Uint8Array.from(readFileSync(join(root, "all.bin")))).toEqual(Uint8Array.from([7]));
    expect(readdirSync(root).sort()).toEqual(["all.bin", "deep"]);
  });

  it("b. refuses an upload over 10 MiB with no call after start()", async () => {
    const harness = await started();
    expect(await reasonOf(harness.desktop.uploadFile!("big.bin", new Uint8Array(CAP + 1)))).toBe("too_large");
    expect(harness.calls()).toBe(0);
    await harness.desktop.uploadFile!("edge.bin", new Uint8Array(CAP));
    expect((await harness.desktop.downloadFile!("edge.bin")).size).toBe(CAP);
  });

  it("m. an upload whose stdin is dropped or cut, even at a multiple of 4 bytes, fails and leaves no file", async () => {
    const data = Uint8Array.from({ length: 12 }, (_, index) => index + 1);
    for (const [name, cutInput] of [["dropped", () => new Uint8Array()], ["cut at 8", (stdin: Uint8Array) => stdin.subarray(0, 8)], ["cut at 11", (stdin: Uint8Array) => stdin.subarray(0, 11)]] as const) {
      const root = tmp();
      const { desktop } = await started({ root, cutInput });
      expect(await reasonOf(desktop.uploadFile!("cut.bin", data)), name).toBe("failed");
      expect(readdirSync(root), name).toEqual([]);
    }
  });

  it("m. an upload passes the expected byte count and sha-256 as the fifth and sixth script arguments", async () => {
    const harness = await started();
    await harness.desktop.uploadFile!("n.bin", new Uint8Array(37));
    expect(harness.transfers[0]).toEqual(["up", expect.any(String), "n.bin", String(CAP), "37", createHash("sha256").update(new Uint8Array(37)).digest("hex")]);
    await harness.desktop.downloadFile!("n.bin");
    expect(harness.transfers[1]).toHaveLength(4);
  });

  it("c. refuses a download of cap+1 bytes, and a stand-in answering cap+1 bytes with exit 0", async () => {
    const root = tmp();
    writeFileSync(join(root, "huge.bin"), "");
    truncateSync(join(root, "huge.bin"), CAP + 1);
    const { desktop } = await started({ root });
    expect(await reasonOf(desktop.downloadFile!("huge.bin"))).toBe("too_large");
    const liar = await started({ reply: () => ({ code: 0, stdout: new Uint8Array(CAP + 1) }) });
    expect(await reasonOf(liar.desktop.downloadFile!("x.bin"))).toBe("too_large");
  });

  it.each(["../x", "a/../../x", "/etc/passwd", "", "a\0b", "a//b", "./a", "a/.", "a/", "a\nb"])("d. refuses the path %j as invalid_path with no call after start()", async (path) => {
    const harness = await started();
    expect(await reasonOf(harness.desktop.uploadFile!(path, new Uint8Array([1])))).toBe("invalid_path");
    expect(await reasonOf(harness.desktop.downloadFile!(path))).toBe("invalid_path");
    expect(harness.calls()).toBe(0);
  });

  it("d. refuses a path of 1025 characters", async () => {
    const harness = await started();
    expect(await reasonOf(harness.desktop.downloadFile!("a".repeat(1025)))).toBe("invalid_path");
    expect(harness.calls()).toBe(0);
  });

  it("e. refuses a root that is a link, and creates nothing in its target", async () => {
    const base = tmp();
    const target = tmp();
    symlinkSync(target, join(base, "Downloads"));
    const { desktop } = await started({ root: join(base, "Downloads") });
    expect(await reasonOf(desktop.uploadFile!("x.bin", new Uint8Array([1])))).toBe("link");
    expect(await reasonOf(desktop.uploadFile!("sub/x.bin", new Uint8Array([1])))).toBe("link");
    expect(await reasonOf(desktop.downloadFile!("x.bin"))).toBe("link");
    expect(readdirSync(target)).toEqual([]);
  });

  it("e. refuses a root that sits under a link", async () => {
    const base = tmp();
    const target = tmp();
    mkdirSync(join(target, "Downloads"));
    symlinkSync(target, join(base, "via"));
    const { desktop } = await started({ root: join(base, "via", "Downloads") });
    expect(await reasonOf(desktop.uploadFile!("x.bin", new Uint8Array([1])))).toBe("link");
    expect(readdirSync(join(target, "Downloads"))).toEqual([]);
  });

  it("f. refuses an upload through a folder that links outside, and creates nothing outside", async () => {
    const root = tmp();
    const outside = tmp();
    symlinkSync(outside, join(root, "sub"));
    const { desktop } = await started({ root });
    expect(await reasonOf(desktop.uploadFile!("sub/x", new Uint8Array([1])))).toBe("link");
    expect(await reasonOf(desktop.uploadFile!("sub/new/x", new Uint8Array([1])))).toBe("link");
    expect(await reasonOf(desktop.downloadFile!("sub/x"))).toBe("link");
    expect(readdirSync(outside)).toEqual([]);
  });

  it("g. refuses both methods when the final name links to an outside file, and leaves that file unchanged", async () => {
    const root = tmp();
    const outside = tmp();
    writeFileSync(join(outside, "secret.txt"), "made-up-secret");
    symlinkSync(join(outside, "secret.txt"), join(root, "name"));
    symlinkSync(join(outside, "missing.txt"), join(root, "dangling"));
    const { desktop } = await started({ root });
    expect(await reasonOf(desktop.downloadFile!("name"))).toBe("link");
    expect(await reasonOf(desktop.uploadFile!("name", new Uint8Array([1])))).toBe("link");
    expect(await reasonOf(desktop.uploadFile!("dangling", new Uint8Array([1])))).toBe("link");
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("made-up-secret");
    expect(readdirSync(outside)).toEqual(["secret.txt"]);
  });

  it("h. refuses a pipe and a folder as not_regular_file within 2 s", async () => {
    const root = tmp();
    execFileSync("mkfifo", [join(root, "pipe")]);
    mkdirSync(join(root, "folder"));
    const { desktop } = await started({ root });
    const began = performance.now();
    expect(await reasonOf(desktop.downloadFile!("pipe"))).toBe("not_regular_file");
    expect(await reasonOf(desktop.downloadFile!("folder"))).toBe("not_regular_file");
    expect(await reasonOf(desktop.uploadFile!("folder", new Uint8Array([1])))).toBe("not_regular_file");
    expect(performance.now() - began).toBeLessThan(2000);
  });

  it("refuses a download of a file with a second hard link, as link", async () => {
    const root = tmp();
    const outside = tmp();
    writeFileSync(join(outside, "secret.txt"), "made-up-secret");
    linkSync(join(outside, "secret.txt"), join(root, "name"));
    writeFileSync(join(root, "plain"), "ok");
    const { desktop } = await started({ root });
    expect(await reasonOf(desktop.downloadFile!("name"))).toBe("link");
    expect((await desktop.downloadFile!("plain")).size).toBe(2);
  });

  it("maps a runner or executor rejection during a transfer to failed, without its text", async () => {
    const secret = "made-up-secret-rejection-text";
    let reject = false;
    const desktop = kind === "docker"
      ? new DockerDesktop({
        name: "d",
        readyPollMs: 1,
        runner: async (argv) => {
          if (argv[1] === "run") return { code: 0, stdout: new TextEncoder().encode("a".repeat(64)), stderr: "", timedOut: false };
          if (argv.includes("test") || !reject) return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
          throw new Error(secret);
        }
      })
      : new SandboxComputerDesktop({ exec: async (command) => {
        if (command === "xdotool" || !reject) return { exitCode: 0, stdout: new TextEncoder().encode("1 1\n"), stderr: "" };
        throw new Error(secret);
      }, fileRoot: "/tmp/omega-r2" });
    await desktop.start();
    reject = true;
    // An upload may have renamed before the runner or executor rejected, so on both desktops it is `unconfirmed`; every download stays `failed`.
    for (const [run, reason] of [[() => desktop.uploadFile!("a.bin", new Uint8Array([1])), "unconfirmed"], [() => desktop.downloadFile!("a.bin"), "failed"]] as const) {
      const error = await run().then(() => undefined, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect((error as ComputerFileTransferError).reason).toBe(reason);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("reports a missing file as not_found and creates nothing on download", async () => {
    const root = tmp();
    const { desktop } = await started({ root });
    expect(await reasonOf(desktop.downloadFile!("nope/none.bin"))).toBe("not_found");
    expect(readdirSync(root)).toEqual([]);
  });

  it("i. refuses both methods before start()", async () => {
    const { desktop } = make(kind);
    await expect(desktop.uploadFile!("a", new Uint8Array([1]))).rejects.toThrow(NOT_RUNNING);
    await expect(desktop.downloadFile!("a")).rejects.toThrow(NOT_RUNNING);
  });

  it("j. copies no output of a failing transfer into the error", async () => {
    const marker = "made-up-file-bytes";
    const { desktop } = await started({ reply: () => ({ code: 3, stdout: new TextEncoder().encode(marker), stderr: marker }) });
    for (const [run, reason] of [[() => desktop.downloadFile!("a.bin"), "failed"], [() => desktop.uploadFile!("a.bin", new TextEncoder().encode(marker)), "unconfirmed"]] as const) {
      const error = await run().then(() => undefined, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect((error as ComputerFileTransferError).reason).toBe(reason);
      expect(String((error as Error).message)).not.toContain(marker);
      expect(String((error as Error).message)).not.toContain("a.bin");
    }
  });

  it("a bad upload count is reported as failed with its own fixed message, not as invalid_path", async () => {
    const { desktop } = await started({ reply: () => ({ code: 16, stderr: "\n#omega-refused 16\n" }) });
    const error = await desktop.uploadFile!("a.bin", new Uint8Array([1])).then(() => undefined, (cause: unknown) => cause as ComputerFileTransferError);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect(error?.reason).toBe("failed");
    expect(error?.message).toBe("the upload byte count or digest was not valid");
  });

  it("a download is accepted only when its stdout length equals the count the script printed on stderr", async () => {
    const data = Uint8Array.from([1, 2, 3, 4, 5]);
    const tag = (count: string, bytes: Uint8Array = data): string => `#omega-count ${count} ${createHash("sha256").update(bytes).digest("hex")}`;
    const ok = await started({ reply: () => ({ code: 0, stdout: data, stderr: `\n${tag("5")}\n` }) });
    expect(Array.from((await ok.desktop.downloadFile!("a.bin")).data)).toEqual([1, 2, 3, 4, 5]);
    const cases: ReadonlyArray<readonly [string, Reply]> = [
      ["cut stdout", { code: 0, stdout: data.slice(0, 3), stderr: tag("5") }],
      ["padded stdout", { code: 0, stdout: Uint8Array.from([1, 2, 3, 4, 5, 6]), stderr: tag("5") }],
      ["dropped stdout", { code: 0, stdout: new Uint8Array(), stderr: tag("5") }],
      ["no count", { code: 0, stdout: data, stderr: "" }],
      ["a bare count without the tag or digest", { code: 0, stdout: data, stderr: "5" }],
      ["count with other text after it", { code: 0, stdout: data, stderr: `${tag("5")} bytes` }],
      ["a count that is not a number", { code: 0, stdout: data, stderr: tag("x") }],
      ["a count with a sign", { code: 0, stdout: data, stderr: tag("+5") }],
      ["the right length and a digest of other bytes", { code: 0, stdout: data, stderr: tag("5", Uint8Array.from([1, 2, 3, 4, 6])) }],
      ["an upper-case digest", { code: 0, stdout: data, stderr: tag("5").toUpperCase().replace("#OMEGA-COUNT", "#omega-count") }],
      ["the tag line before other text", { code: 0, stdout: data, stderr: `${tag("5")}\nwarning: later` }]
    ];
    for (const [name, reply] of cases) {
      const harness = await started({ reply: () => reply });
      const error = await harness.desktop.downloadFile!("a.bin").then(() => undefined, (cause: unknown) => cause as ComputerFileTransferError);
      expect(error, name).toBeInstanceOf(ComputerFileTransferError);
      expect(error?.reason, name).toBe("failed");
      expect(error?.message, name).toBe("the file transfer failed");
    }
  });

  it("the script prints the byte count of a download on stderr, and a real download passes the check", async () => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), Buffer.alloc(1234, 7));
    writeFileSync(join(root, "empty.bin"), "");
    const run = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "down", root, "d.bin", String(CAP)], { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    expect(run.code).toBe(0);
    expect(run.stdout.length).toBe(1234);
    expect(run.stderr).toBe(`\n#omega-count 1234 ${createHash("sha256").update(Buffer.alloc(1234, 7)).digest("hex")}\n`);
    const { desktop } = await started({ root });
    expect((await desktop.downloadFile!("d.bin")).size).toBe(1234);
    expect((await desktop.downloadFile!("empty.bin")).size).toBe(0);
  });

  it("maps each exit code of the script to its reason", async () => {
    const map = { 10: "invalid_path", 11: "link", 12: "not_regular_file", 13: "not_found", 14: "too_large", 15: "failed", 16: "failed", 99: "failed" } as const;
    for (const [code, reason] of Object.entries(map)) {
      const { desktop } = await started({ reply: () => ({ code: Number(code) }) });
      expect(await reasonOf(desktop.downloadFile!("a"))).toBe(reason);
    }
  });

  it("k. ignores a fileRoot only Object.prototype holds, and throws for a relative root or /", async () => {
    const holder = Object.prototype as unknown as { fileRoot?: string };
    holder.fileRoot = "/tmp/omega-ft-evil";
    try {
      const harness = kind === "docker"
        ? await (async () => {
          const seen: string[][] = [];
          const runner: CommandRunner = async (argv) => {
            if (argv[1] === "run") return { code: 0, stdout: new TextEncoder().encode("a".repeat(64)), stderr: "", timedOut: false };
            if (argv.includes("test") || isAppLookup(argv)) return { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
            seen.push([...argv.slice(-4)]);
            return { code: 13, stdout: new Uint8Array(), stderr: "", timedOut: false };
          };
          const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1 });
          await desktop.start();
          return { desktop, seen };
        })()
        : await (async () => {
          const seen: string[][] = [];
          const exec: SandboxExec = async (command, args) => {
            if (command === "xdotool" || isAppLookup(args)) return { exitCode: 0, stdout: new TextEncoder().encode("1 1\n"), stderr: "" };
            seen.push([...args.slice(-4)]);
            return { exitCode: 13, stdout: new Uint8Array(), stderr: "" };
          };
          const desktop = new SandboxComputerDesktop({ exec });
          await desktop.start();
          return { desktop, seen };
        })();
      await reasonOf(harness.desktop.downloadFile!("a"));
      expect(harness.seen[0]?.[1]).toBe(kind === "docker" ? DEFAULT_COMPUTER_FILE_ROOT : "");
      holder.fileRoot = "relative";
      expect(() => (kind === "docker" ? new DockerDesktop({}) : new SandboxComputerDesktop({ exec: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }) }))).not.toThrow();
    } finally {
      delete holder.fileRoot;
    }
    const build = (fileRoot: string) => (kind === "docker"
      ? new DockerDesktop({ fileRoot })
      : new SandboxComputerDesktop({ exec: async () => ({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }), fileRoot }));
    expect(() => build("relative/dir")).toThrow("fileRoot");
    expect(() => build("/")).toThrow("fileRoot");
    expect(() => build("/a/../b")).toThrow();
    expect(() => build("/a/b/")).toThrow("fileRoot");
  });
});

describe.skipIf(process.platform !== "linux")("the sandbox desktop's default file root", () => {
  it("l. is $HOME/Downloads inside the sandbox", async () => {
    const home = tmp();
    const { desktop, start, transfers } = make("sandbox", { home });
    await start();
    await desktop.uploadFile!("note.bin", allBytes);
    expect(Uint8Array.from(readFileSync(join(home, "Downloads", "note.bin")))).toEqual(allBytes);
    expect((await desktop.downloadFile!("note.bin")).data).toEqual(allBytes);
    expect(transfers[0]?.[1]).toBe("");
  });

  it("l. refuses with a message naming fileRoot when HOME is unset", async () => {
    const exec: SandboxExec = async (command, args, options) => {
      if (command === "xdotool") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
      const result = await spawnReal(command, args, { PATH: process.env.PATH ?? "/usr/bin:/bin" }, options?.stdin);
      return { exitCode: result.code ?? 255, stdout: result.stdout, stderr: result.stderr };
    };
    const desktop = new SandboxComputerDesktop({ exec });
    await desktop.start();
    const error = await desktop.uploadFile!("a", new Uint8Array([1])).then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect((error as ComputerFileTransferError).reason).toBe("failed");
    expect((error as Error).message).toContain("fileRoot");
  });

  it("does not block input after a refused transfer", async () => {
    const root = tmp();
    const { desktop, start } = make("sandbox", { root });
    await start();
    expect(await reasonOf(desktop.downloadFile!("missing"))).toBe("not_found");
    await expect(desktop.perform({ type: "type", text: "x" })).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform !== "linux")("the transfer script's tool check", () => {
  it("reports failed, not link, when realpath is missing", async () => {
    const bin = tmp();
    for (const tool of ["mktemp", "head", "wc", "mv", "stat", "dd", "rm", "mkdir", "cat"]) {
      const found = execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      symlinkSync(found, join(bin, tool));
    }
    const root = tmp();
    const run = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "a.bin", String(CAP), "1", sha(new Uint8Array([1]))], { PATH: bin }, new Uint8Array([1]));
    expect(run.code).toBe(1);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("the transfer script's upload length argument", () => {
  it.each(["", "x", "1x", "-1", "1 2", "1.5"])("refuses the expected count %j as invalid and writes nothing", async (count) => {
    const root = tmp();
    const run = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "a.bin", String(CAP), count, sha(new Uint8Array([1]))], { PATH: process.env.PATH ?? "/usr/bin:/bin" }, new Uint8Array([1]));
    expect(run.code).toBe(16);
    expect(readdirSync(root)).toEqual([]);
  });

  it("exits 1 when the written count differs from the expected one, and 0 when it matches", async () => {
    const root = tmp();
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
    const wrong = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "a.bin", String(CAP), "5", sha(new Uint8Array(4))], env, new Uint8Array(4));
    expect(wrong.code).toBe(1);
    expect(readdirSync(root)).toEqual([]);
    const right = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "a.bin", String(CAP), "4", sha(new Uint8Array(4))], env, new Uint8Array(4));
    expect(right.code).toBe(0);
    expect(readFileSync(join(root, "a.bin")).length).toBe(4);
  });
});

describe.skipIf(process.platform !== "linux")("the upload script's cleanup", () => {
  it("sets its temp-file variable and both traps before it makes the temp file", () => {
    const lines = COMPUTER_FILE_TRANSFER_SCRIPT.split("\n");
    const make = lines.findIndex((line) => line.includes("tmp=$(mktemp"));
    const exitTrap = lines.findIndex((line) => line.includes("trap") && line.includes("EXIT"));
    const signalTrap = lines.findIndex((line) => line.includes("trap") && line.includes("TERM"));
    const init = lines.findIndex((line) => /^\s*tmp=\s*$/.test(line));
    expect(make).toBeGreaterThan(-1);
    expect(init).toBeGreaterThan(-1);
    expect(init).toBeLessThan(make);
    expect(exitTrap).toBeGreaterThan(-1);
    expect(exitTrap).toBeLessThan(make);
    expect(signalTrap).toBeGreaterThan(-1);
    expect(signalTrap).toBeLessThan(make);
  });

  it("TERM sent while the upload waits on stdin leaves no .omega-upload file once the script ends", async () => {
    const root = tmp();
    const child = spawn("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "t.bin", String(CAP), "4", sha(new Uint8Array(4))], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    child.stdin.on("error", () => undefined);
    const deadline = Date.now() + 5_000;
    const holds = (): boolean => readdirSync(root).some((name) => name.startsWith(".omega-upload.")) || readdirSync(root, { recursive: true }).some((name) => String(name).includes(".omega-upload."));
    while (!holds() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(holds()).toBe(true);
    child.kill("SIGTERM");
    child.stdin.end();
    const code = await Promise.race([closed, new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 10_000))]);
    if (code === "hung") child.kill("SIGKILL");
    expect(code).toBe(143);
    expect(readdirSync(root, { recursive: true }).filter((name) => String(name).includes(".omega-upload."))).toEqual([]);
    expect(existsSync(join(root, "t.bin"))).toBe(false);
  });
});

const DIGITS = Uint8Array.from({ length: 12 }, (_, index) => index + 1);

describe.skipIf(process.platform !== "linux").each<Kind>(["docker", "sandbox"])("round 5: transfer integrity and atomic writeFile on the %s desktop", (kind) => {
  async function started(options: Make = {}): Promise<Harness> {
    const harness = make(kind, options);
    await harness.start();
    return harness;
  }
  const failed = async (promise: Promise<unknown>): Promise<ComputerFileTransferError | undefined> =>
    promise.then(() => undefined, (cause: unknown) => (cause instanceof ComputerFileTransferError ? cause : new ComputerFileTransferError("invalid_path", `other: ${String(cause)}`)));

  it("item 4: an upload whose bytes are swapped in flight at the same length fails with `failed` and leaves no file", async () => {
    const root = tmp();
    const { desktop } = await started({ root, cutInput: (stdin) => swapBytes(stdin) });
    expect((await failed(desktop.uploadFile!("swap.bin", DIGITS)))?.reason).toBe("failed");
    expect(readdirSync(root)).toEqual([]);
  });

  it("item 4: a download whose bytes are swapped in flight at the same length fails with `failed`", async () => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), DIGITS);
    const { desktop } = await started({ root, alterOutput: (stdout) => swapBytes(stdout) });
    expect((await failed(desktop.downloadFile!("d.bin")))?.reason).toBe("failed");
  });

  it("item 3: a warning line on stderr before the count does not break a download", async () => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), DIGITS);
    const { desktop } = await started({ root, alterStderr: (stderr) => `warning: something unrelated\nanother line\n${stderr}` });
    expect(Array.from((await desktop.downloadFile!("d.bin")).data)).toEqual(Array.from(DIGITS));
  });

  it("item 3: a provider that merges stderr into stdout fails the download with `failed`, and never returns the bytes", async () => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), DIGITS);
    const { desktop } = await started({ root, mergeStderr: true });
    expect((await failed(desktop.downloadFile!("d.bin")))?.reason).toBe("failed");
  });

  it("item 2, positive control: a wc that pads its count with spaces still moves files both ways", async () => {
    const root = tmp();
    const tools = toolPath({ stubs: { wc: 'printf "   %s\\n" "$($REAL "$@")"' } });
    const { desktop } = await started({ root, tools });
    await desktop.uploadFile!("p.bin", DIGITS);
    expect(Array.from((await desktop.downloadFile!("p.bin")).data)).toEqual(Array.from(DIGITS));
  });

  const MISSING = ["realpath", "mv", "stat", "dd", "sha256sum"] as const;
  it.each(MISSING)("item 6: a transfer whose script lacks %s fails with `failed` and leaves the folder as it was", async (tool) => {
    const root = tmp();
    writeFileSync(join(root, "keep.bin"), DIGITS);
    const { desktop } = await started({ root, tools: toolPath({ without: [tool] }) });
    expect((await failed(desktop.uploadFile!("new.bin", DIGITS)))?.reason).toBe("failed");
    expect((await failed(desktop.downloadFile!("keep.bin")))?.reason).toBe("failed");
    expect(readdirSync(root)).toEqual(["keep.bin"]);
  });

  describe("item 5: a file rewritten at the same size during the copy", () => {
    const rewriter = (fromCall: number): string => [
      'f=; for a in "$@"; do case $a in if=*) f=${a#if=} ;; esac; done',
      'n=$(cat "$DIR/dd.count" 2>/dev/null || echo 0); n=$((n + 1)); echo $n >"$DIR/dd.count"',
      '"$REAL" "$@"; s=$?',
      `if [ $n -ge ${fromCall} ] && [ -n "$f" ]; then size=$(stat -c %s -- "$f"); head -c $size /dev/zero | tr '\\0' Z >"$f"; fi`,
      "exit $s"
    ].join("\n");

    it("is refused when it happens after the first read", async () => {
      const root = tmp();
      writeFileSync(join(root, "t.bin"), DIGITS);
      const { desktop } = await started({ root, tools: toolPath({ stubs: { dd: rewriter(1) } }) });
      expect((await failed(desktop.downloadFile!("t.bin")))?.reason).toBe("failed");
    });

    it("is refused when it happens after the last read the script makes of the file", async () => {
      const root = tmp();
      writeFileSync(join(root, "t.bin"), DIGITS);
      // The file's modification time is in the past, so the rewrite moves it whatever the clock's resolution.
      utimesSync(join(root, "t.bin"), new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
      const { desktop } = await started({ root, tools: toolPath({ stubs: { dd: rewriter(2) } }) });
      expect((await failed(desktop.downloadFile!("t.bin")))?.reason).toBe("failed");
    });

    it("is not blamed on a file nobody wrote", async () => {
      const root = tmp();
      writeFileSync(join(root, "t.bin"), DIGITS);
      const { desktop } = await started({ root, tools: toolPath({ stubs: { dd: rewriter(99) } }) });
      expect(Array.from((await desktop.downloadFile!("t.bin")).data)).toEqual(Array.from(DIGITS));
    });
  });

  describe("item 1: writeFile leaves the target as it was when it fails", () => {
    const OLD = "old content\n";
    const leftovers = (root: string): string[] => readdirSync(root).filter((name) => name !== "note.txt");

    it.each([
      ["dropped", () => new Uint8Array()],
      ["cut at 4 bytes", (stdin: Uint8Array) => stdin.subarray(0, 4)],
      ["cut one byte short", (stdin: Uint8Array) => stdin.subarray(0, stdin.length - 1)]
    ] as const)("stdin %s with exit 0: rejects with `failed`, the old content stays and no temp file remains", async (_name, cutInput) => {
      const root = tmp();
      writeFileSync(join(root, "note.txt"), OLD);
      const { desktop } = await started({ root, cutInput });
      const error = await failed(desktop.writeFile(join(root, "note.txt"), "brand new content, longer than four bytes\n"));
      expect(error?.reason).toBe("failed");
      expect(error?.message).not.toContain("brand new");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe(OLD);
      expect(leftovers(root)).toEqual([]);
    });

    it("stdin swapped at the same length: rejects, the old content stays and no temp file remains", async () => {
      const root = tmp();
      writeFileSync(join(root, "note.txt"), OLD);
      const { desktop } = await started({ root, cutInput: (stdin) => swapBytes(stdin, 1, 6) });
      expect((await failed(desktop.writeFile(join(root, "note.txt"), "abcdefghij\n")))?.reason).toBe("failed");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe(OLD);
      expect(leftovers(root)).toEqual([]);
    });

    it("a dropped stdin does not create a file that was not there", async () => {
      const root = tmp();
      const { desktop } = await started({ root, cutInput: () => new Uint8Array() });
      expect((await failed(desktop.writeFile(join(root, "fresh.txt"), "something")))?.reason).toBe("failed");
      expect(readdirSync(root)).toEqual([]);
    });

    it("writes a new file, replaces an old one, and keeps UTF-8 and an empty content exact", async () => {
      const root = tmp();
      const { desktop } = await started({ root });
      await desktop.writeFile(join(root, "note.txt"), "héllo — 日本語 \u{1F600}\n");
      expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("héllo — 日本語 \u{1F600}\n");
      await desktop.writeFile(join(root, "note.txt"), "");
      expect(readFileSync(join(root, "note.txt")).length).toBe(0);
      expect(leftovers(root)).toEqual([]);
    });

    it("a target that is a folder is refused, nothing is written inside it and no temp file remains", async () => {
      const root = tmp();
      mkdirSync(join(root, "note.txt"));
      const { desktop } = await started({ root });
      expect((await failed(desktop.writeFile(join(root, "note.txt"), "x")))?.reason).toBe("failed");
      expect(readdirSync(join(root, "note.txt"))).toEqual([]);
      expect(leftovers(root)).toEqual([]);
    });

    it("an existing file keeps its permission bits, and a new file gets what a plain write would", async () => {
      const root = tmp();
      writeFileSync(join(root, "note.txt"), OLD, { mode: 0o640 });
      execFileSync("chmod", ["640", join(root, "note.txt")]);
      writeFileSync(join(root, "reference.txt"), "r");
      const { desktop } = await started({ root });
      await desktop.writeFile(join(root, "note.txt"), "changed");
      expect(statSync(join(root, "note.txt")).mode & 0o777).toBe(0o640);
      await desktop.writeFile(join(root, "fresh.txt"), "new");
      expect(statSync(join(root, "fresh.txt")).mode & 0o777).toBe(statSync(join(root, "reference.txt")).mode & 0o777);
    });

    it("a path ending in a newline or a slash, and a read-only file, are refused and nothing else is replaced", async () => {
      const root = tmp();
      mkdirSync(join(root, "d"));
      writeFileSync(join(root, "d", "a"), OLD);
      writeFileSync(join(root, "d", "f"), OLD);
      writeFileSync(join(root, "ro.txt"), OLD, { mode: 0o444 });
      const { desktop } = await started({ root });
      expect((await failed(desktop.writeFile(`${join(root, "d", "a")}\n`, "X")))?.reason).toBe("failed");
      expect((await failed(desktop.writeFile(`${join(root, "d", "f")}/`, "Y")))?.reason).toBe("failed");
      expect(readFileSync(join(root, "d", "a"), "utf8")).toBe(OLD);
      expect(readFileSync(join(root, "d", "f"), "utf8")).toBe(OLD);
      if (process.getuid?.() !== 0) {
        expect((await failed(desktop.writeFile(join(root, "ro.txt"), "Z")))?.reason).toBe("failed");
        expect(readFileSync(join(root, "ro.txt"), "utf8")).toBe(OLD);
      }
    });

    it("a missing folder above the target is refused and nothing is created", async () => {
      const root = tmp();
      const { desktop } = await started({ root });
      expect((await failed(desktop.writeFile(join(root, "nope", "note.txt"), "x")))?.reason).toBe("failed");
      expect(readdirSync(root)).toEqual([]);
    });
  });
});

const NL = "\n";
const written = (n: number | string, digest: string): string => `${NL}#omega-written ${n} ${digest}${NL}`;

/** Runs COMPUTER_WRITE_FILE_SCRIPT itself, with the tools of `tools` (the real PATH by default). */
function runWrite(args: readonly string[], input: Uint8Array | undefined, tools?: string) {
  return spawnReal("/bin/sh", ["-c", COMPUTER_WRITE_FILE_SCRIPT, "sh", ...args], { PATH: tools ?? process.env.PATH ?? "/usr/bin:/bin" }, input);
}
const argsFor = (path: string, data: Uint8Array): string[] => [path, String(data.length), sha(data)];

describe.skipIf(process.platform !== "linux")("round 6: the write script's commit point", () => {
  const BODY = new TextEncoder().encode("round six content\n");

  it("prints the tagged line as the last line of stderr after the rename, and only then", async () => {
    const root = tmp();
    const target = join(root, "t.txt");
    const done = await runWrite(argsFor(target, BODY), BODY);
    expect(done.code).toBe(0);
    expect(done.stderr).toBe(written(BODY.length, sha(BODY)));
    expect(readFileSync(target, "utf8")).toBe("round six content\n");
  });

  it("prints no tag for a failure before the rename, and leaves the target as it was", async () => {
    const root = tmp();
    const target = join(root, "t.txt");
    writeFileSync(target, "old\n");
    const cut = await runWrite(argsFor(target, BODY), BODY.subarray(0, 3));
    const padded = await runWrite(argsFor(target, BODY), Uint8Array.from([...BODY, 0x21]));
    const noChmod = await runWrite(argsFor(target, BODY), BODY, toolPath({ without: ["chmod"] }));
    for (const run of [cut, padded, noChmod]) {
      expect(run.code).not.toBe(0);
      expect(run.stderr).not.toContain("#omega-written");
    }
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect(readdirSync(root)).toEqual(["t.txt"]);
  });

  it("an upload prints the same tagged line after its rename and none for a failure", async () => {
    const root = tmp();
    const ok = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "u.bin", String(CAP), String(BODY.length), sha(BODY)], { PATH: process.env.PATH ?? "/usr/bin:/bin" }, BODY);
    expect(ok.code).toBe(0);
    expect(ok.stderr).toBe(written(BODY.length, sha(BODY)));
    const bad = await spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", "up", root, "v.bin", String(CAP), String(BODY.length), sha(BODY)], { PATH: process.env.PATH ?? "/usr/bin:/bin" }, BODY.subarray(0, 2));
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).not.toContain("#omega-written");
    expect(existsSync(join(root, "v.bin"))).toBe(false);
  });
});

describe.skipIf(process.platform !== "linux").each<Kind>(["docker", "sandbox"])("round 6: the host's three outcomes of a write on the %s desktop", (kind) => {
  async function started(options: Make = {}): Promise<Harness> {
    const harness = make(kind, options);
    await harness.start();
    return harness;
  }
  const failed = async (promise: Promise<unknown>): Promise<ComputerFileTransferError | undefined> =>
    promise.then(() => undefined, (cause: unknown) => (cause instanceof ComputerFileTransferError ? cause : new ComputerFileTransferError("invalid_path", `other: ${String(cause)}`)));
  const CONTENT = "content the host sent\n";
  const bytes = new TextEncoder().encode(CONTENT);
  const good = written(bytes.length, sha(bytes));

  it("outcome 2: a result that reports another exit status after the rename still resolves, the bytes being proven by the tag", async () => {
    const root = tmp();
    const { desktop } = await started({ root, alterCode: () => 143 });
    await desktop.writeFile(join(root, "n.txt"), CONTENT);
    expect(readFileSync(join(root, "n.txt"), "utf8")).toBe(CONTENT);
  });

  it("outcome 2: an upload whose exit status is reported wrong after the rename still resolves", async () => {
    const root = tmp();
    const { desktop } = await started({ root, alterCode: () => 1 });
    await expect(desktop.uploadFile!("u.bin", bytes)).resolves.toEqual({ path: "u.bin", size: bytes.length });
    expect(readFileSync(join(root, "u.bin"), "utf8")).toBe(CONTENT);
  });

  it("outcome 3: a runner that exits 0 without running the script makes writeFile and uploadFile reject", async () => {
    const root = tmp();
    const { desktop } = await started({ root, reply: () => ({ code: 0 }) });
    expect((await failed(desktop.writeFile(join(root, "n.txt"), CONTENT)))?.reason).toBe("failed");
    expect((await failed(desktop.uploadFile!("u.bin", bytes)))?.reason).toBe("unconfirmed");
  });

  it.each([
    ["a wrong count", written(bytes.length + 1, sha(bytes))],
    ["a wrong digest", written(bytes.length, sha(new TextEncoder().encode("other")))],
    ["an upper-case digest", written(bytes.length, sha(bytes).toUpperCase())],
    ["a count with a leading zero", written(`0${bytes.length}`, sha(bytes))],
    ["a short digest", written(bytes.length, sha(bytes).slice(1))],
    ["a malformed line", `${NL}#omega-written ${bytes.length}${NL}`],
    ["trailing text on the line", `${NL}#omega-written ${bytes.length} ${sha(bytes)} extra${NL}`],
    ["two tag lines", `${good}${good.slice(1)}`],
    ["the tag followed by another line", `${good}warning${NL}`],
    ["the tag only inside a longer line", `x#omega-written ${bytes.length} ${sha(bytes)}${NL}`]
  ])("outcome 3: %s makes writeFile reject with `failed` and uploadFile with `unconfirmed`", async (_name, stderr) => {
    const root = tmp();
    const { desktop } = await started({ root, reply: () => ({ code: 0, stderr }) });
    expect((await failed(desktop.writeFile(join(root, "n.txt"), CONTENT)))?.reason).toBe("failed");
    expect((await failed(desktop.uploadFile!("u.bin", bytes)))?.reason).toBe("unconfirmed");
  });

  it("outcome 3: a tag whose byte count is not the count of the bytes sent is not accepted by writeFile", async () => {
    const root = tmp();
    const { desktop } = await started({ root, reply: () => ({ code: 0, stderr: written(CONTENT.length, sha(bytes)).replace(String(CONTENT.length), String(CONTENT.length + 5)) }) });
    expect((await failed(desktop.writeFile(join(root, "n.txt"), CONTENT)))?.reason).toBe("failed");
  });

  it("outcome 3: a forged line with a wrong digest, or the right tag twice, is not accepted for write or upload", async () => {
    const root = tmp();
    const wrongDigest = written(bytes.length, sha(new TextEncoder().encode("forged")));
    for (const stderr of [wrongDigest, `${good}${good}`, `${wrongDigest}${good.slice(1)}`]) {
      const { desktop } = await started({ root, reply: () => ({ code: 0, stderr }) });
      expect((await failed(desktop.writeFile(join(root, "n.txt"), CONTENT)))?.reason).toBe("failed");
      expect((await failed(desktop.uploadFile!("u.bin", bytes)))?.reason).toBe("unconfirmed");
    }
  });

  it("a tag that matches the bytes sent is accepted even with earlier stderr lines", async () => {
    const root = tmp();
    const { desktop } = await started({ root, reply: () => ({ code: 0, stderr: `warning: unrelated\n${good}` }) });
    await desktop.writeFile(join(root, "n.txt"), CONTENT);
    await expect(desktop.uploadFile!("u.bin", bytes)).resolves.toBeDefined();
  });

  it("outcome 1: a failure before the rename rejects, prints no tag and leaves the target and the folder as they were", async () => {
    const root = tmp();
    writeFileSync(join(root, "n.txt"), "old\n");
    const { desktop } = await started({ root, cutInput: (stdin) => stdin.subarray(0, 4) });
    expect((await failed(desktop.writeFile(join(root, "n.txt"), CONTENT)))?.reason).toBe("failed");
    expect(readFileSync(join(root, "n.txt"), "utf8")).toBe("old\n");
    expect(readdirSync(root)).toEqual(["n.txt"]);
  });

  it("the error of an unknown outcome is the fixed `failed` write error and holds no content or path", async () => {
    const root = tmp();
    const { desktop } = await started({ root, reply: () => ({ code: 0 }) });
    const error = await failed(desktop.writeFile(join(root, "n.txt"), CONTENT));
    expect(error).toBeDefined();
    expect(error?.message).toBe("the file write failed");
    expect(error?.message).not.toContain("content the host");
    expect(error?.message).not.toContain(root);
  });
});

describe.skipIf(process.platform !== "linux").each<Kind>(["docker", "sandbox"])("round 6: a RED per write failure path on the %s desktop", (kind) => {
  async function started(options: Make = {}): Promise<Harness> {
    const harness = make(kind, options);
    await harness.start();
    return harness;
  }
  const failed = async (promise: Promise<unknown>): Promise<ComputerFileTransferError | undefined> =>
    promise.then(() => undefined, (cause: unknown) => (cause instanceof ComputerFileTransferError ? cause : new ComputerFileTransferError("invalid_path", `other: ${String(cause)}`)));
  const OLD = "old content\n";

  it.each(["realpath", "mktemp", "mv", "chmod", "sha256sum"] as const)("writeFile whose script lacks %s fails, the target is unchanged and no temp file remains", async (tool) => {
    const root = tmp();
    writeFileSync(join(root, "note.txt"), OLD);
    const { desktop } = await started({ root, tools: toolPath({ without: [tool] }) });
    expect((await failed(desktop.writeFile(join(root, "note.txt"), "brand new\n")))?.reason).toBe("failed");
    expect(readFileSync(join(root, "note.txt"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["note.txt"]);
  });

  it("stdin one byte longer than the count: fails and keeps the old content", async () => {
    const root = tmp();
    writeFileSync(join(root, "note.txt"), OLD);
    const { desktop } = await started({ root, cutInput: (stdin) => Uint8Array.from([...stdin, 0x21]) });
    expect((await failed(desktop.writeFile(join(root, "note.txt"), "brand new\n")))?.reason).toBe("failed");
    expect(readFileSync(join(root, "note.txt"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["note.txt"]);
  });

  it("a write to a FIFO is refused as not a regular file, and the FIFO stays", async () => {
    const root = tmp();
    execFileSync("mkfifo", [join(root, "pipe")]);
    const { desktop } = await started({ root });
    expect((await failed(Promise.race([desktop.writeFile(join(root, "pipe"), "x"), new Promise((_, reject) => setTimeout(() => reject(new Error("hung")), 5_000))]))) ?.reason).toBe("failed");
    expect(statSync(join(root, "pipe")).isFIFO()).toBe(true);
    expect(readdirSync(root)).toEqual(["pipe"]);
  });

  it.each(["/.", "/.."])("a path ending in %s is refused and nothing is written", async (tail) => {
    const root = tmp();
    mkdirSync(join(root, "d"));
    const { desktop } = await started({ root });
    await expect(desktop.writeFile(`${join(root, "d")}${tail}`, "x")).rejects.toThrow();
    expect(readdirSync(root)).toEqual(["d"]);
    expect(readdirSync(join(root, "d"))).toEqual([]);
  });

  it("a realpath result that still ends in a newline after one is removed is refused", async () => {
    const root = tmp();
    const tools = toolPath({ stubs: { realpath: 'for last; do :; done; printf "%s\\n\\n" "$last"' } });
    const { desktop } = await started({ root, tools });
    expect((await failed(desktop.writeFile(join(root, "n.txt"), "x")))?.reason).toBe("failed");
    expect(readdirSync(root)).toEqual([]);
  });

  it("writeFile before start() is refused as not running, not as a failed write", async () => {
    const { desktop } = make(kind, {});
    await expect(desktop.writeFile(join(tmp(), "n.txt"), "x")).rejects.toThrow(NOT_RUNNING);
  });
});

describe.skipIf(process.platform !== "linux")("round 6: the write script's own failure paths", () => {
  const BODY = new TextEncoder().encode("abcdefghij\n");

  it("sets its temp-file variable and both traps before it makes the temp file", () => {
    const lines = COMPUTER_WRITE_FILE_SCRIPT.split("\n");
    const make = lines.findIndex((line) => line.includes("tmp=$(mktemp"));
    const init = lines.findIndex((line) => /^\s*tmp=\s*$/.test(line));
    const exitTrap = lines.findIndex((line) => line.includes("trap") && line.includes("EXIT"));
    const signalTrap = lines.findIndex((line) => line.includes("trap") && line.includes("TERM"));
    expect(make).toBeGreaterThan(-1);
    for (const at of [init, exitTrap, signalTrap]) { expect(at).toBeGreaterThan(-1); expect(at).toBeLessThan(make); }
  });

  it("TERM sent while the write waits on stdin: exit 143, no .omega-write file remains, the old target is intact", async () => {
    const root = tmp();
    const target = join(root, "t.txt");
    writeFileSync(target, "old\n");
    const child = spawn("/bin/sh", ["-c", COMPUTER_WRITE_FILE_SCRIPT, "sh", ...argsFor(target, BODY)], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    const closed = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
    child.stdin.on("error", () => undefined);
    const deadline = Date.now() + 5_000;
    while (!readdirSync(root).some((name) => name.startsWith(".omega-write.")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readdirSync(root).some((name) => name.startsWith(".omega-write."))).toBe(true);
    child.kill("SIGTERM");
    child.stdin.end();
    const code = await Promise.race([closed, new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 10_000))]);
    if (code === "hung") child.kill("SIGKILL");
    expect(code).toBe(143);
    expect(readdirSync(root)).toEqual(["t.txt"]);
    expect(readFileSync(target, "utf8")).toBe("old\n");
  });

  it.each([
    ["no count", ["/tmp/x"]],
    ["a count that is not digits", ["/tmp/x", "1x", "a".repeat(64)]],
    ["a count of 13 digits", ["/tmp/x", "1".repeat(13), "a".repeat(64)]],
    ["no digest", ["/tmp/x", "3"]],
    ["an upper-case digest", ["/tmp/x", "3", "A".repeat(64)]],
    ["a short digest", ["/tmp/x", "3", "a".repeat(63)]]
  ] as const)("exits 16 for %s", async (_name, args) => {
    expect((await runWrite(args, new Uint8Array())).code).toBe(16);
  });
});

describe.skipIf(process.platform !== "linux")("round 6: the write script refuses a dot tail by itself", () => {
  it.each(["/.", "/.."])("a path ending in %s exits 10 before anything is made", async (tail) => {
    const root = tmp();
    mkdirSync(join(root, "d"));
    const data = new TextEncoder().encode("x");
    const run = await runWrite(argsFor(`${join(root, "d")}${tail}`, data), data);
    expect(run.code).toBe(10);
    expect(readdirSync(join(root, "d"))).toEqual([]);
  });
});

describe.skipIf(process.platform !== "linux")("round 6: a Docker exec that times out after the rename", () => {
  const data = new TextEncoder().encode("hi there");
  const tag = `\n#omega-written ${data.length} ${sha(data)}\n`;
  const desktopWith = async (stderr: string): Promise<DockerDesktop> => {
    const runner: CommandRunner = async (argv) => {
      const ok = { code: 0, stdout: new Uint8Array(), stderr: "", timedOut: false };
      if (argv[1] === "run") return { ...ok, stdout: new TextEncoder().encode("a".repeat(64)) };
      if (argv.includes("sh")) return { code: null, stdout: new Uint8Array(), stderr, timedOut: true };
      return ok;
    };
    const desktop = new DockerDesktop({ name: "d", runner, readyPollMs: 1, fileRoot: tmp() });
    await desktop.start();
    return desktop;
  };

  it("resolves a write and an upload whose stderr holds the exact tag (outcome 2)", async () => {
    await (await desktopWith(tag)).writeFile("/tmp/x", "hi there");
    await expect((await desktopWith(tag)).uploadFile!("u.bin", data)).resolves.toEqual({ path: "u.bin", size: data.length });
  });

  it("rejects writeFile with `failed` and uploadFile with `unconfirmed` when the timed-out exec printed no tag (outcome 3)", async () => {
    expect((await reasonOf((await desktopWith("")).writeFile("/tmp/x", "hi there")))).toBe("failed");
    expect((await reasonOf((await desktopWith("")).uploadFile!("u.bin", data)))).toBe("unconfirmed");
  });

  it("a timed-out download is always `failed`, tag or not", async () => {
    expect(await reasonOf((await desktopWith(`\n#omega-count ${data.length} ${sha(data)}\n`)).downloadFile!("u.bin"))).toBe("failed");
  });
});

describe.skipIf(process.platform !== "linux")("round 6b: the commit point itself, with a tool that stays on PATH and fails", () => {
  const BODY = new TextEncoder().encode("round six b content\n");
  const OLD = "old\n";
  const real = (): string => process.env.PATH ?? "/usr/bin:/bin";
  const upArgs = (root: string, name: string): string[] => ["up", root, name, String(CAP), String(BODY.length), sha(BODY)];
  const runUp = (root: string, name: string, tools: string, input: Uint8Array = BODY) =>
    spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", ...upArgs(root, name)], { PATH: tools }, input);

  it.each([["mv", "exit 1"], ["chmod", "exit 1"], ["realpath", 'for last; do :; done; printf "%s\\n" "$last"; exit 1']] as const)(
    "the write script with %s failing exits nonzero, prints no tag, keeps the old target and leaves no temp file", async (tool, stub) => {
      const root = tmp();
      const target = join(root, "t.txt");
      writeFileSync(target, OLD);
      const run = await runWrite(argsFor(target, BODY), BODY, toolPath({ stubs: { [tool]: stub } }));
      expect(run.code).not.toBe(0);
      expect(run.stderr).not.toContain("#omega-written");
      expect(readFileSync(target, "utf8")).toBe(OLD);
      expect(readdirSync(root)).toEqual(["t.txt"]);
    });

  it("the upload script with mv failing exits nonzero, prints no tag, keeps the old target and leaves no temp file", async () => {
    const root = tmp();
    writeFileSync(join(root, "u.bin"), OLD);
    const run = await runUp(root, "u.bin", toolPath({ stubs: { mv: "exit 1" } }));
    expect(run.code).not.toBe(0);
    expect(run.stderr).not.toContain("#omega-written");
    expect(readFileSync(join(root, "u.bin"), "utf8")).toBe(OLD);
    expect(readdirSync(root)).toEqual(["u.bin"]);
  });

  it("a realpath that fails without output stops the write script before anything is made", async () => {
    const root = tmp();
    const run = await runWrite(argsFor(join(root, "t.txt"), BODY), BODY, toolPath({ stubs: { realpath: "exit 1" } }));
    expect(run.code).not.toBe(0);
    expect(run.stderr).not.toContain("#omega-written");
    expect(readdirSync(root)).toEqual([]);
  });

  describe.each<Kind>(["docker", "sandbox"])("on the %s desktop", (kind) => {
    const failed = async (promise: Promise<unknown>): Promise<ComputerFileTransferError | undefined> =>
      promise.then(() => undefined, (cause: unknown) => (cause instanceof ComputerFileTransferError ? cause : new ComputerFileTransferError("invalid_path", `other: ${String(cause)}`)));

    it.each([["mv", "exit 1"], ["chmod", "exit 1"], ["realpath", 'for last; do :; done; printf "%s\\n" "$last"; exit 1']] as const)(
      "writeFile with %s failing rejects with `failed`, the old target is unchanged and no temp file remains", async (tool, stub) => {
        const root = tmp();
        writeFileSync(join(root, "note.txt"), OLD);
        const harness = make(kind, { root, tools: toolPath({ stubs: { [tool]: stub } }) });
        await harness.start();
        expect((await failed(harness.desktop.writeFile(join(root, "note.txt"), "brand new\n")))?.reason).toBe("failed");
        expect(readFileSync(join(root, "note.txt"), "utf8")).toBe(OLD);
        expect(readdirSync(root)).toEqual(["note.txt"]);
      });

    it("uploadFile with mv failing rejects with `failed`, the old target is unchanged and no temp file remains", async () => {
      const root = tmp();
      writeFileSync(join(root, "u.bin"), OLD);
      const harness = make(kind, { root, tools: toolPath({ stubs: { mv: "exit 1" } }) });
      await harness.start();
      expect((await failed(harness.desktop.uploadFile!("u.bin", BODY)))?.reason).toBe("failed");
      expect(readFileSync(join(root, "u.bin"), "utf8")).toBe(OLD);
      expect(readdirSync(root)).toEqual(["u.bin"]);
    });
  });

  it("a write that succeeds leaves the bytes in the target and the tag as the last line", async () => {
    const root = tmp();
    const target = join(root, "t.txt");
    const run = await runWrite(argsFor(target, BODY), BODY, real());
    expect(run.code).toBe(0);
    expect(readFileSync(target)).toEqual(Buffer.from(BODY));
    expect(run.stderr.endsWith(`\n#omega-written ${BODY.length} ${sha(BODY)}\n`)).toBe(true);
  });
});


describe.skipIf(process.platform !== "linux")("round 7: realpath's exit status, the new-file chmod guard and an upload with no tag", () => {
  const BODY = new TextEncoder().encode("round seven content\n");
  const OLD = "old\n";
  const TAG = /\n#omega-written \d{1,12} [0-9a-f]{64}\n$/;
  /** A realpath that works on every call but the `nth`, where it prints its last argument, a plausible answer, and exits 1. */
  const failsOnCall = (nth: number): string =>
    `f="$DIR/.calls"; n=$(cat "$f" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" >"$f"; if [ "$n" -eq ${nth} ]; then for last; do :; done; printf "%s\\n" "$last"; exit 1; fi; exec "$REAL" "$@"`;
  const run = (args: readonly string[], tools: string, input?: Uint8Array) =>
    spawnReal("/bin/sh", ["-c", COMPUTER_FILE_TRANSFER_SCRIPT, "sh", ...args], { PATH: tools }, input);
  const failed = async (promise: Promise<unknown>): Promise<ComputerFileTransferError | undefined> =>
    promise.then(() => undefined, (cause: unknown) => (cause instanceof ComputerFileTransferError ? cause : new ComputerFileTransferError("invalid_path", `other: ${String(cause)}`)));
  const started = async (kind: Kind, root: string, options: Make): Promise<Harness> => {
    const harness = make(kind, { root, ...options });
    await harness.start();
    return harness;
  };

  // The upload script calls realpath five times: `/`, the root, the path, the parent and the path again.
  it.each([2, 3, 4, 5])("the upload script stops when realpath exits 1 on call %i after printing a plausible path", async (nth) => {
    const root = tmp();
    const result = await run(["up", root, "u.bin", String(CAP), String(BODY.length), sha(BODY)], toolPath({ stubs: { realpath: failsOnCall(nth) } }), BODY);
    expect(result.code).not.toBe(0);
    expect(result.stderr).not.toContain("#omega-written");
    expect(readdirSync(root)).toEqual([]);
  });

  // The download script calls realpath four times: `/`, the root, the path and, after the copy, the path again.
  it.each([2, 3, 4])("the download script stops when realpath exits 1 on call %i after printing a plausible path", async (nth) => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), BODY);
    const result = await run(["down", root, "d.bin", String(CAP)], toolPath({ stubs: { realpath: failsOnCall(nth) } }));
    expect(result.code).not.toBe(0);
  });

  it.each<Kind>(["docker", "sandbox"])("uploadFile on the %s desktop is refused when realpath exits 1 after printing a plausible path", async (kind) => {
    const root = tmp();
    const harness = make(kind, { root, tools: toolPath({ stubs: { realpath: failsOnCall(3) } }) });
    await harness.start();
    expect(await failed(harness.desktop.uploadFile!("u.bin", BODY))).toBeDefined();
    expect(readdirSync(root)).toEqual([]);
  });

  it.each<Kind>(["docker", "sandbox"])("downloadFile on the %s desktop is refused when realpath exits 1 after the copy", async (kind) => {
    const root = tmp();
    writeFileSync(join(root, "d.bin"), BODY);
    const harness = make(kind, { root, tools: toolPath({ stubs: { realpath: failsOnCall(4) } }) });
    await harness.start();
    expect(await failed(harness.desktop.downloadFile!("d.bin"))).toBeDefined();
  });

  it("the write script with chmod failing on a target that does not exist exits nonzero, prints no tag and leaves no file", async () => {
    const root = tmp();
    const target = join(root, "fresh.txt");
    const result = await runWrite(argsFor(target, BODY), BODY, toolPath({ stubs: { chmod: "exit 1" } }));
    expect(result.code).not.toBe(0);
    expect(result.stderr).not.toContain("#omega-written");
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it.each<Kind>(["docker", "sandbox"])("writeFile on the %s desktop with chmod failing on a new file rejects with `failed` and leaves no file", async (kind) => {
    const root = tmp();
    const harness = make(kind, { root, tools: toolPath({ stubs: { chmod: "exit 1" } }) });
    await harness.start();
    expect((await failed(harness.desktop.writeFile(join(root, "fresh.txt"), "brand new\n")))?.reason).toBe("failed");
    expect(readdirSync(root)).toEqual([]);
  });

  // A signal that lands once the rename ran leaves the upload unknown: the script must not announce a refusal for it.
  const renamesThenSignals = 'for last; do :; done; "$REAL" "$@" || exit 1; kill -TERM "$PPID"; sleep 1';

  it("the upload script that is signalled after its rename exits 143, prints no tag and announces no refusal", async () => {
    const root = tmp();
    const result = await run(["up", root, "u.bin", String(CAP), String(BODY.length), sha(BODY)], toolPath({ stubs: { mv: renamesThenSignals } }), BODY);
    expect(result.code).toBe(143);
    expect(result.stderr).not.toContain("#omega-written");
    expect(result.stderr).not.toContain("#omega-refused");
    expect(readFileSync(join(root, "u.bin"))).toEqual(Buffer.from(BODY));
  });

  it("the upload script whose rename fails announces its refusal", async () => {
    const root = tmp();
    const result = await run(["up", root, "u.bin", String(CAP), String(BODY.length), sha(BODY)], toolPath({ stubs: { mv: "exit 1" } }), BODY);
    expect(result.code).toBe(1);
    expect(result.stderr.endsWith("\n#omega-refused 1\n")).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it.each<Kind>(["docker", "sandbox"])("uploadFile on the %s desktop reports `unconfirmed` when a signal lands after the rename", async (kind) => {
    const root = tmp();
    const harness = await started(kind, root, { tools: toolPath({ stubs: { mv: renamesThenSignals } }) });
    expect((await failed(harness.desktop.uploadFile!("u.bin", BODY)))?.reason).toBe("unconfirmed");
    expect(readFileSync(join(root, "u.bin"))).toEqual(Buffer.from(BODY));
  });

  // A stand-in executor that runs the real script, so the rename happens, then hides the tag and reports a made-up exit code.
  describe.each<Kind>(["docker", "sandbox"])("an upload on the %s desktop whose output carries no tag", (kind) => {
    it.each([0, 1, 2, 10, 11, 12, 13, 14, 15, 16])("reports `unconfirmed`, not the reason exit %i names, after a real rename", async (code) => {
      const root = tmp();
      writeFileSync(join(root, "u.bin"), OLD);
      const harness = make(kind, { root, alterCode: () => code, alterStderr: (stderr) => stderr.replace(TAG, "") });
      await harness.start();
      expect((await failed(harness.desktop.uploadFile!("u.bin", BODY)))?.reason).toBe("unconfirmed");
      expect(readFileSync(join(root, "u.bin"), "utf8")).toBe(Buffer.from(BODY).toString("utf8"));
    });

    it("keeps the reason of a refusal the script announced, and reports `unconfirmed` when the executor changes the exit code or repeats the marker", async () => {
      const root = tmp();
      mkdirSync(join(root, "dir"));
      const refused = await started(kind, root, {});
      expect((await failed(refused.desktop.uploadFile!("dir", BODY)))?.reason).toBe("not_regular_file");
      for (const alter of [{ alterCode: () => 13 }, { alterStderr: (stderr: string) => stderr + stderr }] as const) {
        const harness = await started(kind, root, alter);
        expect((await failed(harness.desktop.uploadFile!("dir", BODY)))?.reason).toBe("unconfirmed");
      }
    });
  });

  // A stand-in provider that runs the real script, so the rename happens, then rejects with an error that carries no stderr.
  describe("a sandbox desktop whose executor rejects after the script ran", () => {
    const rejects = (): unknown => Object.assign(new Error("the sandbox exec failed (exec_failed)"), { code: "exec_failed" });
    const rejecting = async (root: string): Promise<Harness> => started("sandbox", root, { rejectAfterRun: rejects });

    it("reports an upload as `unconfirmed`, with the new bytes on disk", async () => {
      const root = tmp();
      writeFileSync(join(root, "u.bin"), OLD);
      const harness = await rejecting(root);
      expect((await failed(harness.desktop.uploadFile!("u.bin", BODY)))?.reason).toBe("unconfirmed");
      expect(readFileSync(join(root, "u.bin"), "utf8")).toBe(Buffer.from(BODY).toString("utf8"));
    });

    it("keeps `failed` for a download", async () => {
      const root = tmp();
      writeFileSync(join(root, "d.bin"), BODY);
      expect((await failed((await rejecting(root)).desktop.downloadFile!("d.bin")))?.reason).toBe("failed");
    });

    it("keeps `failed` for writeFile", async () => {
      const root = tmp();
      expect((await failed((await rejecting(root)).desktop.writeFile(join(root, "w.txt"), "text\n")))?.reason).toBe("failed");
    });
  });
});
