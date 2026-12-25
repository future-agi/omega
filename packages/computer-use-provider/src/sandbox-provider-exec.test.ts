import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { SandboxExecInput, SandboxExecResult, SandboxProvider, SandboxWorkspace } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { COMPUTER_FILE_TRANSFER_SCRIPT, COMPUTER_WRITE_FILE_SCRIPT, ComputerFileTransferError, OMEGA_COMPUTER_MAX_FILE_BYTES } from "./file-transfer.js";
import { SandboxComputerDesktop } from "./sandbox-desktop.js";
import { sandboxExecFromProvider } from "./sandbox-provider-exec.js";
import { TEST_PNG } from "./test-desktop.test-support.js";

const WORKSPACE: SandboxWorkspace = { id: "ws-1", rootDir: "/tmp", providerId: "stand-in", createdAt: "2026-01-01T00:00:00.000Z" };
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Fixture {
  readonly root: string;
  readonly provider: StandIn;
  readonly argvLog: string;
}

/** A provider over a text-only channel: it runs the real program (no shell) and decodes stdout as UTF-8. */
class StandIn implements SandboxProvider {
  readonly kind = "stand-in";
  readonly inputs: SandboxExecInput[] = [];
  /** Returns a verdict to skip the run and report a timeout or cancellation instead. */
  verdict: (input: SandboxExecInput) => "timedOut" | "cancelled" | undefined = () => undefined;
  /** Replaces the stdin the command receives, as a provider that drops or cuts stdin does. */
  cutStdin: (stdin: string) => string = (stdin) => stdin;
  /** Appends stderr to stdout and reports an empty stderr, as a provider that merges the two streams does. */
  mergeStderr = false;
  constructor(private readonly path: string) {}

  async createWorkspace(): Promise<SandboxWorkspace> {
    return WORKSPACE;
  }

  async collectArtifacts(): Promise<readonly []> {
    return [];
  }

  async destroyWorkspace(): Promise<void> {}

  async exec(_workspace: SandboxWorkspace, input: SandboxExecInput): Promise<SandboxExecResult> {
    this.inputs.push(input);
    const base = { stderr: "", durationMs: 1, evidence: {} as SandboxExecResult["evidence"] };
    const verdict = this.verdict(input);
    if (verdict === "timedOut") return { ...base, exitCode: -1, stdout: "", timedOut: true, truncated: false };
    if (verdict === "cancelled") return { ...base, exitCode: -1, stdout: "", timedOut: false, truncated: false, cancelled: true };
    const cap = input.maxOutputBytes ?? 1_000_000;
    return new Promise((resolve, reject) => {
      const child = spawn(input.command, [...(input.args ?? [])], { env: { ...input.env, PATH: this.path }, stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let truncated = false;
      child.stdout.on("data", (chunk: Buffer) => {
        const room = cap - size;
        if (chunk.length > room) truncated = true;
        const kept = chunk.subarray(0, Math.max(0, room));
        out.push(kept);
        size += kept.length;
      });
      child.stderr.on("data", (chunk: Buffer) => (this.mergeStderr ? out : err).push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ ...base, exitCode: code ?? -1, stdout: new TextDecoder().decode(Buffer.concat(out)), stderr: Buffer.concat(err).toString("utf8"), timedOut: false, truncated });
      });
      child.stdin.on("error", () => undefined);
      child.stdin.end(input.stdin === undefined ? undefined : this.cutStdin(input.stdin));
    });
  }
}

function fixture(options: { readonly withXdotool?: boolean; readonly failSecondMktemp?: boolean } = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "omega-cloud-desktop-"));
  roots.push(root);
  const bin = path.join(root, "bin");
  const argvLog = path.join(root, "xdotool.argv");
  const pngPath = path.join(root, "test.png");
  writeFileSync(pngPath, TEST_PNG);
  const make = (name: string, script: string): void => {
    const file = path.join(bin, name);
    writeFileSync(file, script);
    chmodSync(file, 0o755);
  };
  mkdirSync(bin);
  if (options.withXdotool !== false) {
    make("xdotool", `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${argvLog}'; done\ncase "$1" in\n  getdisplaygeometry) echo '1280 800' ;;\n  exec) sleep 30 & ;;\nesac\nexit 0\n`);
  }
  if (options.failSecondMktemp === true) {
    const counter = path.join(root, "mktemp.count");
    const real = execFileSync("sh", ["-c", "command -v mktemp"], { encoding: "utf8" }).trim();
    make("mktemp", `#!/bin/sh\nn=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'\nif [ "$n" -eq 2 ]; then exit 1; fi\nexec '${real}' "$@"\n`);
  }
  make("scrot", `#!/bin/sh\nfor last; do :; done\ncat '${pngPath}' > "$last"\n`);
  const provider = new StandIn(`${bin}:/usr/bin:/bin`);
  return { root, provider, argvLog };
}

/** Writes a stub over `name` on the fixture's PATH; `$REAL` is the real tool's path. */
function addStub(f: Fixture, name: string, body: string): void {
  const real = execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  const file = path.join(f.root, "bin", name);
  writeFileSync(file, `#!/bin/sh\nREAL=${real}\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Swaps the first two base64 characters of `text`, which differ: the same length, other bytes. */
function swapFirstTwo(text: string): string {
  if (text[0] === text[1]) throw new Error("the test data must start with two different base64 characters");
  return `${text[1]}${text[0]}${text.slice(2)}`;
}
const DATA12 = Uint8Array.from({ length: 12 }, (_, index) => index + 1);

/** Runs the adapter once for `command`, then returns the raw provider result of that same call, so the tests do not copy the wrapper. */
async function rawResult(f: Fixture, command: string, args: readonly string[]): Promise<SandboxExecResult> {
  await sandboxExecFromProvider(f.provider, WORKSPACE)(command, args);
  const sent = f.provider.inputs.at(-1);
  if (sent === undefined) throw new Error("the adapter sent nothing");
  return f.provider.exec(WORKSPACE, sent);
}

function fileDesktopFor(f: Fixture, fileRoot: string): SandboxComputerDesktop {
  return new SandboxComputerDesktop({ exec: sandboxExecFromProvider(f.provider, WORKSPACE, { maxOutputBytes: 33_554_432 }), fileRoot, timeoutMs: 50_000 });
}

function desktopFor(f: Fixture, options: { readonly maxOutputBytes?: number; readonly timeoutMs?: number } = {}): SandboxComputerDesktop {
  return new SandboxComputerDesktop({
    exec: sandboxExecFromProvider(f.provider, WORKSPACE, options.maxOutputBytes === undefined ? undefined : { maxOutputBytes: options.maxOutputBytes }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs })
  });
}

describe("sandboxExecFromProvider", () => {
  it("a screenshot over a text-only provider returns the PNG byte for byte", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    const png = await desktop.screenshot();
    expect(Array.from(png)).toEqual(Array.from(TEST_PNG));
    expect(png[0]).toBe(0x89);
  });

  it("start() refuses with the missing-tool message when xdotool is not on PATH", async () => {
    const f = fixture({ withXdotool: false });
    const desktop = desktopFor(f);
    await expect(desktop.start()).rejects.toThrow(/the sandbox has no xdotool on PATH/);
  });

  it("a result cut at maxOutputBytes rejects", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE, { maxOutputBytes: 24 });
    // TEST_PNG is 29 bytes, 40 base64 characters: more than the 24 the provider keeps (the display geometry, with its trailer, takes 18).
    await expect(exec("cat", ["--", path.join(f.root, "test.png")])).rejects.toThrow(/output was cut at the size limit/);
    const desktop = desktopFor(f, { maxOutputBytes: 24 });
    await desktop.start();
    await expect(desktop.screenshot()).rejects.toThrow(/exec failed/);
  });

  it("a timed-out click rejects and input stays blocked", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    f.provider.verdict = (input) => ((input.args ?? []).includes("click") ? "timedOut" : undefined);
    await expect(desktop.perform({ type: "click", x: 5, y: 6, button: "left", clicks: 1 })).rejects.toThrow(/exec failed/);
    f.provider.verdict = () => undefined;
    await expect(desktop.perform({ type: "click", x: 5, y: 6, button: "left", clicks: 1 })).rejects.toThrow(/input stays blocked/);
  });

  it("a typed text with $(...), ; and quotes arrives as one argument and runs nothing", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    const marker = path.join(f.root, "marker");
    const text = `$(touch ${marker}); touch ${marker}; 'quoted' "double" \`touch ${marker}\``;
    await desktop.perform({ type: "type", text });
    const lines = readFileSync(f.argvLog, "utf8").split("\n").filter((line) => line.length > 0);
    expect(lines.at(-1)).toBe(text);
    expect(existsSync(marker)).toBe(false);
  });

  it("a failed exec's error does not contain the typed text", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    const text = "made-up-secret-typed-text";
    for (const verdict of ["timedOut", "cancelled"] as const) {
      f.provider.verdict = () => verdict;
      const error = await desktop.perform({ type: "type", text }).then(() => undefined, (e: unknown) => e as Error);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).not.toContain(text);
    }
    f.provider.verdict = () => undefined;
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    f.provider.verdict = () => "timedOut";
    const direct = await exec("xdotool", ["type", text]).then(() => undefined, (e: unknown) => e as Error);
    expect(direct?.message).toMatch(/timed out/);
    expect(direct?.message).not.toContain(text);
  });

  it("binary stdin, including invalid UTF-8 and a leading BOM, reaches the command byte for byte", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    for (const [name, bytes] of [["invalid", [0xff, 0xfe, 0x41]], ["bom", [0xef, 0xbb, 0xbf, 0x41]], ["empty", []]] as const) {
      const file = path.join(f.root, `${name}.bin`);
      const result = await exec("tee", ["--", file], { stdin: Uint8Array.from(bytes) });
      expect(result.exitCode).toBe(0);
      expect(Array.from(readFileSync(file))).toEqual(bytes);
    }
  });

  it("a command given no stdin reads an empty one", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    const result = await exec("cat", []);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBe(0);
  });

  it("a stdin that merely looks like the wrapper's marker or a shell line runs nothing", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    const marker = path.join(f.root, "marker");
    const file = path.join(f.root, "out.txt");
    const text = `b64\n$(touch ${marker})\n; touch ${marker}\n`;
    await exec("tee", ["--", file], { stdin: new TextEncoder().encode(text) });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(existsSync(marker)).toBe(false);
  });

  it("a wrapper that is terminated leaves no temp file with the decoded stdin or the output", async () => {
    const f = fixture();
    const tmpDir = path.join(f.root, "tmpdir");
    mkdirSync(tmpDir);
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    await exec("sh", ["-c", "kill -TERM $PPID; sleep 2"], { stdin: new TextEncoder().encode("made-up-file-bytes"), env: { TMPDIR: tmpDir } }).catch(() => undefined);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it("a cancelled result rejects, for the adapter and for a desktop", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    f.provider.verdict = () => "cancelled";
    await expect(exec("xdotool", ["getdisplaygeometry"])).rejects.toThrow(/cancelled/);
    const desktop = desktopFor(f);
    await expect(desktop.start()).rejects.toThrow(/exec failed/);
  });

  it.skipIf(process.platform !== "linux")("a result cut at a line boundary is rejected although the provider reports no cut", async () => {
    const f = fixture();
    writeFileSync(path.join(f.root, "big.bin"), Buffer.alloc(400, 0xab));
    const real = await rawResult(f, "cat", ["--", path.join(f.root, "big.bin")]);
    const lines = real.stdout.split("\n");
    expect(lines.length).toBeGreaterThan(4);
    for (const keep of [1, 2, lines.length - 3]) {
      const cut = new StandIn("/usr/bin:/bin");
      cut.exec = async () => ({ ...real, stdout: `${lines.slice(0, keep).join("\n")}\n`, truncated: false });
      await expect(sandboxExecFromProvider(cut, WORKSPACE)("cat", [])).rejects.toThrow(/trailer is missing/);
    }
  });

  it.skipIf(process.platform !== "linux")("a SandboxComputerDesktop over the adapter round-trips all 256 byte values and 10 MiB, byte for byte", async () => {
    const f = fixture();
    const root = path.join(f.root, "files");
    const desktop = fileDesktopFor(f, root);
    await desktop.start();
    const all = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(await desktop.uploadFile("all.bin", all)).toEqual({ path: "all.bin", size: 256 });
    expect(Array.from(readFileSync(path.join(root, "all.bin")))).toEqual(Array.from(all));
    expect(Array.from((await desktop.downloadFile("all.bin")).data)).toEqual(Array.from(all));
    const big = new Uint8Array(OMEGA_COMPUTER_MAX_FILE_BYTES);
    for (let index = 0; index < big.length; index += 1) big[index] = (index * 31 + (index >> 8)) & 0xff;
    expect(await desktop.uploadFile("big.bin", big)).toEqual({ path: "big.bin", size: big.length });
    const down = await desktop.downloadFile("big.bin");
    expect(down.size).toBe(big.length);
    expect(Buffer.compare(Buffer.from(down.data), Buffer.from(big))).toBe(0);
  }, 60_000);

  it.skipIf(process.platform !== "linux")("a PNG, a zip header and a leading BOM upload over the adapter unchanged", async () => {
    const f = fixture();
    const root = path.join(f.root, "files");
    const desktop = fileDesktopFor(f, root);
    await desktop.start();
    for (const [name, bytes] of [["a.png", TEST_PNG], ["b.zip", Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00])], ["bom.txt", Uint8Array.from([0xef, 0xbb, 0xbf, 0x41])]] as const) {
      expect(await desktop.uploadFile(name, bytes)).toEqual({ path: name, size: bytes.length });
      expect(Array.from(readFileSync(path.join(root, name)))).toEqual(Array.from(bytes));
    }
  });

  it.skipIf(process.platform !== "linux")("an executor rejection during a transfer is a ComputerFileTransferError (unconfirmed for an upload, failed for a download), holding no bytes or path", async () => {
    const secret = "made-up-secret-file-bytes";
    const desktop = new SandboxComputerDesktop({
      exec: async (command) => {
        if (command === "xdotool") return { exitCode: 0, stdout: new TextEncoder().encode("1280 800\n"), stderr: "" };
        throw new Error(`boom ${secret}`);
      },
      fileRoot: "/tmp/omega-r2-root"
    });
    await desktop.start();
    for (const [run, reason] of [[() => desktop.uploadFile("x.bin", new TextEncoder().encode(secret)), "unconfirmed"], [() => desktop.downloadFile("x.bin"), "failed"]] as const) {
      const error = await run().then(() => undefined, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect((error as ComputerFileTransferError).reason).toBe(reason);
      expect((error as Error).message).not.toContain(secret);
      expect((error as Error).message).not.toContain("x.bin");
    }
  });

  it.skipIf(process.platform !== "linux")("the exec environment holds only DISPLAY, so the sandbox's HOME is not seen and a desktop needs fileRoot", async () => {
    const f = fixture();
    const desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(f.provider, WORKSPACE) });
    await desktop.start();
    expect(f.provider.inputs.at(-1)?.env).toEqual({ DISPLAY: ":99" });
    const error = await desktop.uploadFile("x.bin", new Uint8Array([1])).then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect((error as ComputerFileTransferError).reason).toBe("failed");
    expect((error as Error).message).toMatch(/set the fileRoot option/);
  });

  it("the missing-tool line names GNU coreutils", async () => {
    const f = fixture({ withXdotool: false });
    await expect(desktopFor(f).start()).rejects.toThrow(/GNU coreutils/);
  });

  it("open_app returns while the started app keeps running", async () => {
    const f = fixture();
    const pidFile = path.join(f.root, "editor.pid");
    addStub(f, "sleep", `[ "$1" = 31 ] && echo $$ > '${pidFile}'\nexec "$REAL" "$@"`);
    const desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(f.provider, WORKSPACE), apps: { editor: ["sleep", "31"] } });
    await desktop.start();
    const started = Date.now();
    await desktop.perform({ type: "open_app", app: "editor" });
    expect(Date.now() - started).toBeLessThan(8_000);
    await vi.waitFor(() => { expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+\n$/); });
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(process.kill(pid, 0)).toBe(true);
    process.kill(pid);
  }, 10_000);

  it.skipIf(process.platform !== "linux")("writeFile then readFile round-trips text through the write script and cat", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    const file = path.join(f.root, "note.txt");
    await desktop.writeFile(file, "made-up text, café\n");
    expect(readFileSync(file, "utf8")).toBe("made-up text, café\n");
    expect(await desktop.readFile(file)).toBe("made-up text, café\n");
  });

  it("DISPLAY and timeoutMs reach the provider's exec input", async () => {
    const f = fixture();
    const desktop = desktopFor(f, { timeoutMs: 4321 });
    await desktop.start();
    const input = f.provider.inputs.at(-1);
    expect(input?.env).toMatchObject({ DISPLAY: ":99" });
    expect(input?.timeoutMs).toBe(4321);
    expect(input?.command).toBe("sh");
  });

  it("output whose base64 length is cut mid-group rejects", async () => {
    const f = fixture();
    const real = await rawResult(f, "cat", ["--", path.join(f.root, "test.png")]);
    const [first, ...rest] = real.stdout.split("\n");
    const cutProvider = new StandIn("/usr/bin:/bin");
    cutProvider.exec = async () => ({ ...real, stdout: [first!.slice(0, -1), ...rest].join("\n"), truncated: false });
    await expect(sandboxExecFromProvider(cutProvider, WORKSPACE)("cat", [])).rejects.toThrow(/not base64|length/);
  });
  it.skipIf(process.platform !== "linux")("output with one whole middle base64 line removed and the trailer kept does not match the trailer", async () => {
    const f = fixture();
    writeFileSync(path.join(f.root, "big.bin"), Buffer.alloc(400, 0xab));
    const real = await rawResult(f, "cat", ["--", path.join(f.root, "big.bin")]);
    const lines = real.stdout.split("\n");
    expect(lines[1]!.length).toBe(76);
    const cut = new StandIn("/usr/bin:/bin");
    cut.exec = async () => ({ ...real, stdout: [lines[0], ...lines.slice(2)].join("\n"), truncated: false });
    await expect(sandboxExecFromProvider(cut, WORKSPACE)("cat", [])).rejects.toThrow(/does not match the trailer/);
  });

  it.skipIf(process.platform !== "linux")("an upload whose provider drops stdin, or cuts it at a multiple of 4 base64 characters, fails and leaves no file", async () => {
    const data = Uint8Array.from({ length: 30 }, (_, index) => index + 1);
    for (const [name, cut] of [["dropped", () => ""], ["cut at 8 characters", (stdin: string) => stdin.slice(0, 8)], ["cut at 20 characters", (stdin: string) => stdin.slice(0, 20)]] as const) {
      const f = fixture();
      f.provider.cutStdin = cut;
      const root = path.join(f.root, "files");
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      const error = await desktop.uploadFile("cut.bin", data).then(() => undefined, (cause: unknown) => cause);
      expect(error, name).toBeInstanceOf(ComputerFileTransferError);
      expect((error as ComputerFileTransferError).reason, name).toBe("failed");
      expect(existsSync(path.join(root, "cut.bin")), name).toBe(false);
      expect(existsSync(root) ? readdirSync(root) : [], name).toEqual([]);
    }
  });

  it("a provider.exec rejection becomes a fixed error with no cause and none of its text", async () => {
    const secret = "made-up-secret-typed-text";
    const f = fixture();
    f.provider.exec = async () => { throw new Error(`boom ${secret}`); };
    const error = await sandboxExecFromProvider(f.provider, WORKSPACE)("xdotool", ["type", secret]).then(() => undefined, (cause: unknown) => cause as Error);
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toBe("the sandbox exec failed");
    expect(error?.cause).toBeUndefined();
  });

  it("a provider error with an identifier code gives the code in the message and on the error, and none of its other fields", async () => {
    const canary = "SECRET-CANARY-typed-text";
    const f = fixture();
    f.provider.exec = async () => { throw Object.assign(new Error(`image missing ${canary}`), { code: "image_unavailable", detail: canary, cause: new Error(canary) }); };
    const error = await sandboxExecFromProvider(f.provider, WORKSPACE)("xdotool", ["type", canary]).then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
    expect(error?.message).toBe("the sandbox exec failed (image_unavailable)");
    expect(error?.code).toBe("image_unavailable");
    expect(error?.cause).toBeUndefined();
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(canary);
    expect(String(error?.stack)).not.toContain(canary);
  });

  it("a provider error whose code is not a short identifier gives the fixed message with no code", async () => {
    const canary = "SECRET-CANARY-typed-text";
    for (const code of [canary, "has space", "UPPER", "a".repeat(41), "", 7, null, { toString: () => "image_unavailable" }]) {
      const f = fixture();
      f.provider.exec = async () => { throw Object.assign(new Error(canary), { code }); };
      const error = await sandboxExecFromProvider(f.provider, WORKSPACE)("xdotool", ["type", canary]).then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
      expect(error?.message, String(code)).toBe("the sandbox exec failed");
      expect(error?.code, String(code)).toBeUndefined();
      expect(error?.cause).toBeUndefined();
    }
    // A code only Object.prototype holds is not the provider's.
    const f = fixture();
    f.provider.exec = async () => { throw new Error(canary); };
    Object.defineProperty(Object.prototype, "code", { value: "image_unavailable", configurable: true });
    try {
      const error = await sandboxExecFromProvider(f.provider, WORKSPACE)("xdotool", []).then(() => undefined, (cause: unknown) => cause as Error);
      expect(error?.message).toBe("the sandbox exec failed");
    } finally {
      delete (Object.prototype as { code?: string }).code;
    }
  });

  it("a provider error whose code getter throws, or that holds the code only on a cause, gives the fixed message", async () => {
    const canary = "SECRET-CANARY-typed-text";
    const getter = Object.defineProperty(new Error(canary), "code", { get() { throw new Error(canary); } });
    const nested = Object.assign(new Error(canary), { cause: Object.assign(new Error(canary), { code: "image_unavailable" }) });
    for (const thrown of [getter, nested, canary, undefined, null]) {
      const f = fixture();
      f.provider.exec = async () => { throw thrown; };
      const error = await sandboxExecFromProvider(f.provider, WORKSPACE)("xdotool", [canary]).then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
      expect(error?.message).toBe("the sandbox exec failed");
      expect(error?.code).toBeUndefined();
      expect(error?.cause).toBeUndefined();
    }
  });

  it("the desktop carries the provider's code in its own start error, with no canary and no cause", async () => {
    const canary = "SECRET-CANARY-typed-text";
    const f = fixture();
    f.provider.exec = async () => { throw Object.assign(new Error(canary), { code: "container_start_failed", detail: canary }); };
    const desktop = new SandboxComputerDesktop({ exec: sandboxExecFromProvider(f.provider, WORKSPACE) });
    const error = await desktop.start().then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
    expect(error?.message).toBe("'xdotool' in the sandbox desktop exec failed (container_start_failed)");
    expect(error?.code).toBe("container_start_failed");
    expect(error?.cause).toBeUndefined();
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(canary);
    // An executor of the caller's own that throws a plain error keeps the fixed message.
    const plain = new SandboxComputerDesktop({ exec: async () => { throw new Error(canary); } });
    const fixed = await plain.start().then(() => undefined, (cause: unknown) => cause as Error & { code?: string });
    expect(fixed?.message).toBe("'xdotool' in the sandbox desktop exec failed");
    expect(fixed?.code).toBeUndefined();
  });

  it("refuses a container-kind provider at once, before any exec, and points to the choices that work", async () => {
    const f = fixture();
    const container = Object.assign(Object.create(Object.getPrototypeOf(f.provider)) as StandIn, f.provider, { kind: "container" });
    expect(() => sandboxExecFromProvider(container, WORKSPACE)).toThrow(/new container for each command/);
    expect(() => sandboxExecFromProvider(container, WORKSPACE)).toThrow(/^Use createMachineDesktop/);
    expect(() => sandboxExecFromProvider(container, WORKSPACE)).toThrow(/await createMachineDesktop\(\)/);
    expect(container.inputs).toEqual([]);
    // Another kind is not refused.
    expect(() => sandboxExecFromProvider(f.provider, WORKSPACE)).not.toThrow();
  });

  it("stdout longer than maxOutputBytes is rejected on the host even when the provider reports no cut, and stderr is bounded", async () => {
    const f = fixture();
    const real = await rawResult(f, "cat", ["--", path.join(f.root, "test.png")]);
    const loud = new StandIn("/usr/bin:/bin");
    loud.exec = async () => ({ ...real, stdout: real.stdout.repeat(10), truncated: false });
    await expect(sandboxExecFromProvider(loud, WORKSPACE, { maxOutputBytes: real.stdout.length * 2 })("cat", [])).rejects.toThrow(/output was cut at the size limit/);
    const noisy = new StandIn("/usr/bin:/bin");
    noisy.exec = async () => ({ ...real, stderr: "e".repeat(100_000) });
    const result = await sandboxExecFromProvider(noisy, WORKSPACE)("cat", []);
    expect(result.stderr.length).toBeLessThanOrEqual(8192);
  });

  it("a command that leaves a process writing to the shared output does not make the run look cut", async () => {
    const f = fixture();
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    for (let round = 0; round < 8; round += 1) {
      // The writer starts after the foreground output and keeps writing for longer than the wrapper's tail takes.
      const result = await exec("sh", ["-c", "printf start; (i=0; while [ $i -lt 20000 ]; do printf x; i=$((i+1)); done) &"]);
      expect(result.exitCode).toBe(0);
      expect(new TextDecoder().decode(result.stdout)).toContain("start");
    }
  });

  it("a wrapper that receives SIGPIPE exits 143 and leaves no temp file", async () => {
    const f = fixture();
    const tmpDir = path.join(f.root, "tmpdir");
    mkdirSync(tmpDir);
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    const result = await exec("sh", ["-c", "kill -PIPE $PPID; sleep 2"], { env: { TMPDIR: tmpDir } });
    expect(result.exitCode).toBe(143);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it("a wrapper whose second temp file cannot be made exits 125 and leaves no temp file", async () => {
    const f = fixture({ failSecondMktemp: true });
    const tmpDir = path.join(f.root, "tmpdir");
    mkdirSync(tmpDir);
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    const result = await exec("true", [], { env: { TMPDIR: tmpDir } });
    expect(result.exitCode).toBe(125);
    expect(readdirSync(tmpDir)).toEqual([]);
  });

  it("the wrapper's tool check and refusal line name mkdir", async () => {
    const f = fixture({ withXdotool: false });
    await expect(desktopFor(f).start()).rejects.toThrow(/mkdir/);
    // A PATH holding every tool but mkdir: the wrapper refuses with exit 127 and names mkdir.
    const bin = path.join(f.root, "nomkdir");
    mkdirSync(bin);
    for (const tool of ["sh", "base64", "mktemp", "head", "rm", "wc", "cat", "true", "xdotool", "scrot"]) {
      const source = tool === "xdotool" || tool === "scrot" ? path.join(f.root, "bin", tool) : execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim();
      if (existsSync(source)) symlinkSync(source, path.join(bin, tool));
      else writeFileSync(path.join(bin, tool), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const provider = new StandIn(bin);
    const result = await sandboxExecFromProvider(provider, WORKSPACE)("true", []);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toMatch(/no mkdir on PATH/);
  });

  it("a result whose exitCode differs from the status in its trailer is rejected, whichever way it differs", async () => {
    const f = fixture();
    const failed = await rawResult(f, "sh", ["-c", "exit 1"]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toMatch(/\n#0 1\n$/);
    const succeeded = await rawResult(f, "sh", ["-c", "exit 0"]);
    expect(succeeded.stdout).toMatch(/\n#0 0\n$/);
    for (const [real, reported] of [[failed, 0], [succeeded, 1], [failed, 2]] as const) {
      const liar = new StandIn("/usr/bin:/bin");
      liar.exec = async () => ({ ...real, exitCode: reported });
      await expect(sandboxExecFromProvider(liar, WORKSPACE)("sh", [])).rejects.toThrow(/exit status does not match its trailer/);
    }
    const exact = await sandboxExecFromProvider(f.provider, WORKSPACE)("sh", ["-c", "printf out; exit 3"]);
    expect(exact.exitCode).toBe(3);
    expect(new TextDecoder().decode(exact.stdout)).toBe("out");
  });

  it("a trailer without a status is rejected as cut", async () => {
    const f = fixture();
    const real = await rawResult(f, "sh", ["-c", "printf out"]);
    const old = new StandIn("/usr/bin:/bin");
    old.exec = async () => ({ ...real, stdout: real.stdout.replace(/ 0\n$/, "\n") });
    await expect(sandboxExecFromProvider(old, WORKSPACE)("sh", [])).rejects.toThrow(/trailer is missing/);
  });

  it("a wc that pads its count with spaces still gives a valid trailer", async () => {
    const f = fixture();
    addStub(f, "wc", 'printf "   %s\\n" "$($REAL "$@")"');
    const result = await sandboxExecFromProvider(f.provider, WORKSPACE)("sh", ["-c", "printf out"]);
    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toBe("out");
    const raw = await rawResult(f, "sh", ["-c", "printf out"]);
    expect(raw.stdout).toMatch(/\n#3 0\n$/);
  });

  it("a late writer that appends while a slow base64 runs cannot make the trailer disagree with the body", async () => {
    const f = fixture();
    // base64 prints its body at once, then the stub waits; the command's background writer appends after 0.2 s, inside that wait.
    addStub(f, "base64", '"$REAL" "$@"; s=$?; sleep 0.5; exit $s');
    const exec = sandboxExecFromProvider(f.provider, WORKSPACE);
    const result = await exec("sh", ["-c", "(sleep 0.2; printf x) & printf start"]);
    expect(result.exitCode).toBe(0);
    expect(new TextDecoder().decode(result.stdout)).toBe("start");
  });

  describe.skipIf(process.platform !== "linux")("writeFile writes a temp file in the target's folder, checks it and renames it", () => {
    const OLD = "old content\n";
    const NEW = "made-up-secret-file-content, 39 bytes+\n";
    const leftovers = (f: Fixture): string[] => readdirSync(f.root).filter((name) => !["bin", "test.png", "note.txt", "xdotool.argv"].includes(name));

    it.each([
      ["dropped", () => ""],
      ["cut at 8 characters", (stdin: string) => stdin.slice(0, 8)],
      ["cut at 20 characters", (stdin: string) => stdin.slice(0, 20)],
      ["two base64 characters swapped, same length", swapFirstTwo]
    ] as const)("a provider that sends stdin %s with exit 0 makes it reject; the old file stays, no temp file remains, the error holds no content", async (_name, cut) => {
      const f = fixture();
      f.provider.cutStdin = cut;
      const desktop = desktopFor(f);
      await desktop.start();
      const file = path.join(f.root, "note.txt");
      writeFileSync(file, OLD);
      const error = await desktop.writeFile(file, NEW).then(() => undefined, (cause: unknown) => cause as Error);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect((error as ComputerFileTransferError).reason).toBe("failed");
      expect(error?.message).not.toContain("made-up-secret");
      expect(error?.message).not.toContain(file);
      expect(readFileSync(file, "utf8")).toBe(OLD);
      expect(leftovers(f)).toEqual([]);
    });

    it("content larger than the output cap is written and resolves, since nothing is echoed back", async () => {
      const f = fixture();
      const desktop = desktopFor(f, { maxOutputBytes: 4096 });
      await desktop.start();
      const file = path.join(f.root, "note.txt");
      const big = "0123456789abcdef".repeat(2048);
      await desktop.writeFile(file, big);
      expect(readFileSync(file, "utf8")).toBe(big);
      expect(leftovers(f)).toEqual([]);
    });
  });

  describe.skipIf(process.platform !== "linux")("transfers through the adapter keep their bytes", () => {
    it("an upload whose base64 stdin has two characters swapped fails with `failed` and leaves no file", async () => {
      const f = fixture();
      f.provider.cutStdin = swapFirstTwo;
      const root = path.join(f.root, "files");
      mkdirSync(root);
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      const error = await desktop.uploadFile("swap.bin", DATA12).then(() => undefined, (cause: unknown) => cause as ComputerFileTransferError);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect(error?.reason).toBe("failed");
      expect(readdirSync(root)).toEqual([]);
    });

    it("a download whose base64 stdout has two characters swapped fails with `failed`", async () => {
      const f = fixture();
      const root = path.join(f.root, "files");
      mkdirSync(root);
      writeFileSync(path.join(root, "d.bin"), DATA12);
      const real = f.provider.exec.bind(f.provider);
      f.provider.exec = async (workspace, input) => {
        const result = await real(workspace, input);
        return input.args?.[8] === "down" ? { ...result, stdout: swapFirstTwo(result.stdout) } : result;
      };
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      const error = await desktop.downloadFile("d.bin").then(() => undefined, (cause: unknown) => cause as ComputerFileTransferError);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect(error?.reason).toBe("failed");
    });

    it("a warning line the script's tools write to stderr does not break a download", async () => {
      const f = fixture();
      addStub(f, "dd", 'echo "dd: a warning" >&2; exec "$REAL" "$@"');
      const root = path.join(f.root, "files");
      mkdirSync(root);
      writeFileSync(path.join(root, "d.bin"), DATA12);
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      expect(Array.from((await desktop.downloadFile("d.bin")).data)).toEqual(Array.from(DATA12));
    });

    it("more than 4096 bytes of stderr before the count do not hide it: the adapter keeps the end of stderr", async () => {
      const f = fixture();
      addStub(f, "dd", 'head -c 6000 /dev/zero | tr "\\0" w >&2; echo >&2; exec "$REAL" "$@"');
      const root = path.join(f.root, "files");
      mkdirSync(root);
      writeFileSync(path.join(root, "d.bin"), DATA12);
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      expect(Array.from((await desktop.downloadFile("d.bin")).data)).toEqual(Array.from(DATA12));
    });

    it("a provider that merges stderr into stdout fails a download with `failed`", async () => {
      const f = fixture();
      f.provider.mergeStderr = true;
      const root = path.join(f.root, "files");
      mkdirSync(root);
      writeFileSync(path.join(root, "d.bin"), DATA12);
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      const error = await desktop.downloadFile("d.bin").then(() => undefined, (cause: unknown) => cause as ComputerFileTransferError);
      expect(error).toBeInstanceOf(ComputerFileTransferError);
      expect(error?.reason).toBe("failed");
    });

    it("positive control: a wc that pads its count still moves a file both ways", async () => {
      const f = fixture();
      addStub(f, "wc", 'printf "   %s\\n" "$($REAL "$@")"');
      const root = path.join(f.root, "files");
      mkdirSync(root);
      const desktop = fileDesktopFor(f, root);
      await desktop.start();
      await desktop.uploadFile("p.bin", DATA12);
      expect(Array.from((await desktop.downloadFile("p.bin")).data)).toEqual(Array.from(DATA12));
    });
  });
});

describe.skipIf(process.platform !== "linux")("round 6: a write through the adapter and the three outcomes", () => {
  const NEW = "made-up round six content\n";
  const TAG = /\n#omega-written \d{1,12} [0-9a-f]{64}\n$/;
  const faults: ReadonlyArray<readonly [string, (r: SandboxExecResult) => SandboxExecResult]> = [
    ["a result the provider flags as cut", (r) => ({ ...r, truncated: true })],
    ["a result the provider flags as timed out", (r) => ({ ...r, timedOut: true, exitCode: -1 })],
    ["a result the provider reports as cancelled", (r) => ({ ...r, cancelled: true, exitCode: -1 })],
    ["an exit status that differs from the trailer", (r) => ({ ...r, exitCode: 7 })],
    ["a result whose stdout was lost", (r) => ({ ...r, stdout: "" })]
  ];

  /** True for the wrapper call that runs `script` (and, for the transfer script, in `mode`): the script text and its mode are the call's own arguments after the wrapper's marker, program and `-c`. */
  const isCall = (input: SandboxExecInput, script: string, mode?: string): boolean =>
    input.args?.[3] === "b64" && input.args[4] === "sh" && input.args[6] === script && (mode === undefined || input.args[8] === mode);

  async function writeWith(fault: (r: SandboxExecResult) => SandboxExecResult, strip: boolean) {
    const f = fixture();
    const real = f.provider.exec.bind(f.provider);
    let armed = false;
    let fired = 0;
    f.provider.exec = async (workspace, input) => {
      const result = await real(workspace, input);
      if (!armed || !isCall(input, COMPUTER_WRITE_FILE_SCRIPT)) return result;
      fired += 1;
      return fault(strip ? { ...result, stderr: result.stderr.replace(TAG, "") } : result);
    };
    const desktop = desktopFor(f);
    await desktop.start();
    armed = true;
    const file = path.join(f.root, "note.txt");
    writeFileSync(file, "old\n");
    const error = await desktop.writeFile(file, NEW).then(() => undefined, (cause: unknown) => cause as Error);
    expect(fired).toBe(1);
    return { f, file, error };
  }

  it.each(faults)("outcome 2: %s after the rename does not fail a write the tag proves", async (_name, fault) => {
    const { file, error } = await writeWith(fault, false);
    expect(error).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe(NEW);
  });

  it.each(faults)("outcome 3: %s with no tag rejects with `failed`, and the error holds no content, path or stderr", async (_name, fault) => {
    const { file, error } = await writeWith(fault, true);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect((error as ComputerFileTransferError).reason).toBe("failed");
    expect(error?.message).not.toContain("made-up");
    expect(error?.message).not.toContain(file);
    expect(error?.message).not.toContain("omega-written");
  });

  it("outcome 3: a provider that reports exit 0 for a script that never ran rejects", async () => {
    const f = fixture();
    const desktop = desktopFor(f);
    await desktop.start();
    f.provider.exec = async () => ({ exitCode: 0, stdout: "\n#0 0\n", stderr: "", timedOut: false, truncated: false, durationMs: 1, evidence: {} as SandboxExecResult["evidence"] });
    const file = path.join(f.root, "note.txt");
    const error = await desktop.writeFile(file, NEW).then(() => undefined, (cause: unknown) => cause as Error);
    expect(error).toBeInstanceOf(ComputerFileTransferError);
    expect(existsSync(file)).toBe(false);
  });

  it.each(faults)("outcome 2: %s after an upload's rename does not fail an upload the tag proves", async (_name, fault) => {
    const f = fixture();
    const real = f.provider.exec.bind(f.provider);
    let armed = false;
    let fired = 0;
    f.provider.exec = async (workspace, input) => {
      const result = await real(workspace, input);
      if (!armed || !isCall(input, COMPUTER_FILE_TRANSFER_SCRIPT, "up")) return result;
      fired += 1;
      return fault(result);
    };
    const root = path.join(f.root, "files");
    mkdirSync(root);
    const desktop = fileDesktopFor(f, root);
    await desktop.start();
    armed = true;
    await expect(desktop.uploadFile("p.bin", DATA12)).resolves.toEqual({ path: "p.bin", size: DATA12.length });
    expect(fired).toBe(1);
    expect(Array.from(readFileSync(path.join(root, "p.bin")))).toEqual(Array.from(DATA12));
  });
});

