import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, MACOS_SEATBELT_EXECUTABLE, resolveSandboxShellConfinement } from "./index.js";

// Audit L05-F05 (verify probe v02b): two LocalSandboxes whose roots sit under the OS temp directory, as
// every docs example and the harness provider's default put them. With confineShell "auto" (report
// "enforced"), sandbox B wrote into sandbox A's root, because the kernel's writable roots always held the
// whole shared temp tree (os.tmpdir(), /tmp, /var/tmp). A sandbox's commands may now write its root and
// its own private temp directory, not the temp tree around them.

const SEATBELT = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
const created: string[] = [];
const sandboxes: LocalSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.dispose?.();
  for (const directory of created.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function tempRoot(label: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), `omega-f05-${label}-`));
  created.push(directory);
  return directory;
}

function sandbox(root: string, extra: Record<string, unknown> = {}): LocalSandbox {
  const made = new LocalSandbox({ mode: "local", root, confineShell: "auto", ...extra });
  sandboxes.push(made);
  return made;
}

const write = (target: string) => ({
  command: process.execPath,
  args: ["-e", "try { require('fs').writeFileSync(process.argv[1], 'from-b'); console.log('wrote'); } catch (e) { console.log('refused ' + e.code); }", target]
});

describe.runIf(SEATBELT)("LocalSandbox confined writes and the shared temp tree (macOS seatbelt)", () => {
  it("refuses a write into another sandbox's root under the OS temp directory, report enforced", async () => {
    const rootA = await tempRoot("a");
    const b = sandbox(await tempRoot("b"));
    const result = await b.run(write(path.join(rootA, "from-b.txt")));
    expect(b.describeConfinement().shell.writeConfinement).toBe("enforced");
    expect(result.stdout.trim()).toBe("refused EPERM");
    expect(existsSync(path.join(rootA, "from-b.txt"))).toBe(false);
  });

  it("refuses a write into another sandbox's private temp directory", async () => {
    const a = sandbox(await tempRoot("a"));
    const b = sandbox(await tempRoot("b"));
    await a.run({ command: process.execPath, args: ["-e", "require('fs').writeFileSync(require('path').join(process.env.TMPDIR, 'a.txt'), 'a')"] });
    const aTemp = a.describeTempDirectory().path!;
    const result = await b.run(write(path.join(aTemp, "a.txt")));
    expect(result.stdout.trim()).toBe("refused EPERM");
    expect(await readFile(path.join(aTemp, "a.txt"), "utf8")).toBe("a");
  });

  it("lets a command write its own root and its own private temp directory", async () => {
    const root = await tempRoot("own");
    const own = sandbox(root);
    expect((await own.run(write(path.join(root, "mine.txt")))).stdout.trim()).toBe("wrote");
    const result = await own.run({ command: "sh", args: ["-c", "echo x > \"$TMPDIR/scratch.txt\" && cat \"$TMPDIR/scratch.txt\""] });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("x");
  });

  it("lists the private temp directory, not the shared temp tree, among the writable roots", async () => {
    const own = sandbox(await tempRoot("roots"));
    await own.run({ command: "true" });
    const roots = own.describeConfinement().shell.writableRoots;
    const shared = [await realpath(tmpdir()), "/private/tmp", "/private/var/tmp"];
    for (const entry of shared) expect(roots).not.toContain(entry);
    expect(roots).toContain(await realpath(own.describeTempDirectory().path!));
  });

  it("refuses a literal /tmp write, which extraWritablePaths can admit again", async () => {
    const name = `omega-f05-literal-${process.pid}-${Date.now()}.txt`;
    const literal = path.join("/tmp", name);
    created.push(literal);
    expect((await sandbox(await tempRoot("lit")).run(write(literal))).stdout.trim()).toBe("refused EPERM");
    const admitted = sandbox(await tempRoot("lit2"), { extraWritablePaths: ["/tmp"] });
    expect((await admitted.run(write(literal))).stdout.trim()).toBe("wrote");
  });

  it("refuses macOS's bare mktemp, which writes the shared per-user temp directory, and admits mktemp -p \"$TMPDIR\"", async () => {
    const own = sandbox(await tempRoot("mktemp"));
    const bare = await own.run({ command: "sh", args: ["-c", "mktemp"] });
    expect(bare.exitCode).not.toBe(0);
    expect(bare.stderr).toMatch(/Operation not permitted/);
    const scoped = await own.run({ command: "sh", args: ["-c", "f=$(mktemp -p \"$TMPDIR\") && echo ok > \"$f\" && cat \"$f\""] });
    expect(scoped.exitCode, scoped.stderr).toBe(0);
    expect(scoped.stdout.trim()).toBe("ok");
  });

  it('keeps the shared temp tree writable with tempDirectory: "shared", as before', async () => {
    const rootA = await tempRoot("sa");
    const shared = sandbox(await tempRoot("sb"), { tempDirectory: "shared" });
    expect((await shared.run(write(path.join(rootA, "from-b.txt")))).stdout.trim()).toBe("wrote");
  });
});

describe("resolveSandboxShellConfinement scratch directories", () => {
  const darwin = { platform: "darwin" as const, hasExecutable: () => true };

  it("admits only the given scratch directories when scratchDirectories is set", async () => {
    const root = await tempRoot("plan");
    const own = await tempRoot("plan-tmp");
    const plan = resolveSandboxShellConfinement({ root, mode: "auto", scratchDirectories: [own], ...darwin });
    expect(plan.writableRoots).toEqual([await realpath(own), await realpath(root)].sort());
  });

  it("admits the shared temp tree when scratchDirectories is unset", async () => {
    const plan = resolveSandboxShellConfinement({ root: await tempRoot("plan2"), mode: "auto", ...darwin });
    expect(plan.writableRoots).toContain(await realpath(tmpdir()));
  });
});

describe("LocalSandbox private temp directory, any platform", () => {
  it("gives a second sandbox a different TMPDIR, so a name one writes is not the other's file", async () => {
    // Minimal child env omits the host's XDG_RUNTIME_DIR. Establish the documented Linux
    // private-temp precondition with a real directory, cleaned up by afterEach.
    const env = process.platform === "linux" ? { XDG_RUNTIME_DIR: await tempRoot("runtime") } : {};
    const a = new LocalSandbox({ mode: "local", root: await tempRoot("pa"), env });
    const b = new LocalSandbox({ mode: "local", root: await tempRoot("pb"), env });
    sandboxes.push(a, b);
    const at = (name: string) => ({ command: process.execPath, args: ["-e", `process.stdout.write(require('path').join(process.env.TMPDIR, ${JSON.stringify(name)}))`] });
    const resultA = await a.run(at("same.txt"));
    const resultB = await b.run(at("same.txt"));
    expect(resultA.exitCode, resultA.stderr).toBe(0);
    expect(resultB.exitCode, resultB.stderr).toBe(0);
    const pathA = resultA.stdout;
    const pathB = resultB.stdout;
    expect(pathA).not.toBe(pathB);
    await writeFile(pathA, "a");
    expect(existsSync(pathB)).toBe(false);
  });
});
