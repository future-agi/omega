// fw107b r21 (review R21-OPS-01): the bin keeps standard output and standard error masked until the process exits, so
// a write made after the command settled (an exit handler) is masked like any other. Starts the real bin from dist as
// its own process, with a preload that registers the exit handler first, and output going to a file (a pipe written
// at exit is asynchronous on some platforms).
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/index.js");
const TIMEOUT_MS = 180_000;
/** A synthetic value (not a credential) in a credential-named environment variable. */
const VALUE = "late-exit-Zq3vT8bLm2Xr7Kp1Wn5Yc9";

let home = "";
beforeAll(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-late-exit-"));
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("the bin masks what is written after the command settles", () => {
  it("an exit handler that prints an env credential value writes [redacted] on both streams", async () => {
    const preload = path.join(home, "late-writer.mjs");
    await writeFile(preload, 'process.on("exit", () => { process.stdout.write(`exit-out ${process.env.OMEGA_LATE_EXIT_API_KEY}\\n`); process.stderr.write(`exit-err ${process.env.OMEGA_LATE_EXIT_API_KEY}\\n`); });\n');
    const outFile = path.join(home, "output.txt");
    const fd = openSync(outFile, "w");
    let status: number | null;
    try {
      status = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, "--version"], {
        cwd: home,
        stdio: ["ignore", fd, fd],
        timeout: 90_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_LATE_EXIT_API_KEY: VALUE }
      }).status;
    } finally {
      closeSync(fd);
    }
    const output = readFileSync(outFile, "utf8");
    expect(status).toBe(0);
    expect(output).toContain("exit-out [redacted]");
    expect(output).toContain("exit-err [redacted]");
    expect(output).not.toContain(VALUE);
  }, TIMEOUT_MS);
});

// fw107b r24 (review R23-LATE-MASK-FAILURE-CAN-STILL-EXIT-ZERO): a masking failure in an exit handler that then sets
// exit code 0 still exits 1 (the masked writers reassert it at process exit).
describe("a late masking failure exits nonzero", () => {
  it("an exit handler repeats an env value past the occurrence bound, then sets exit code 0: the process exits 1", async () => {
    const preload = path.join(home, "late-failure.mjs");
    await writeFile(preload, 'process.on("exit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exitCode = 0; });\n');
    const outFile = path.join(home, "failure-output.txt");
    const fd = openSync(outFile, "w");
    let status: number | null;
    try {
      status = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, "--version"], {
        cwd: home,
        stdio: ["ignore", fd, fd],
        timeout: 90_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_LATE_REPEAT_API_KEY: "aaaaaaaa" }
      }).status;
    } finally {
      closeSync(fd);
    }
    const output = readFileSync(outFile, "utf8");
    expect(output).not.toContain("aaaaaaaa");
    expect(status).toBe(1);
  }, TIMEOUT_MS);
});

// fw107b r24 (review R24-OPS-LATE-EXIT-ORDER-STILL-EXITS-ZERO): the same, with the exit handler registered after the
// masked writers were installed (at beforeExit, once the command settled), so it runs after their own exit listeners.
describe("a late masking failure exits nonzero in either listener order", () => {
  it("an exit handler registered after the masking repeats a value past the bound and sets exit code 0: still 1", async () => {
    const preload = path.join(home, "late-failure-after.mjs");
    await writeFile(preload, 'process.once("beforeExit", () => { process.on("exit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exitCode = 0; }); });\n');
    const outFile = path.join(home, "failure-after-output.txt");
    const fd = openSync(outFile, "w");
    let status: number | null;
    try {
      status = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, "--version"], {
        cwd: home,
        stdio: ["ignore", fd, fd],
        timeout: 90_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_LATE_REPEAT_API_KEY: "aaaaaaaa" }
      }).status;
    } finally {
      closeSync(fd);
    }
    expect(readFileSync(outFile, "utf8")).not.toContain("aaaaaaaa");
    expect(status).toBe(1);
  }, TIMEOUT_MS);
});

// fw107b r25 (reviews R24-OPS-FIRST-FAILURE-DURING-EXIT-MISSES-LATCH, R24-OPS-LATE-EXIT-ORDER-STILL-EXITS-ZERO): the exit
// wrapper is in place before any exit, and process.exit(0) after a failure exits 1, from an exit listener (where Node
// exits without emitting "exit" again) and from a beforeExit handler.
describe("a late masking failure then process.exit(0) exits nonzero", () => {
  const cases: readonly (readonly [string, string])[] = [
    ["from an exit listener registered after the masking", 'process.once("beforeExit", () => { process.on("exit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exit(0); }); });\n'],
    ["from a beforeExit handler", 'process.once("beforeExit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exit(0); });\n'],
    // r25 pre-commit review (R25-OPS-EXIT-LATCH-ALLOWS-WRAPPED-ZERO-STATUS): 256 exits 0 on POSIX.
    ["with process.exit(256) from an exit listener", 'process.once("beforeExit", () => { process.on("exit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exit(256); }); });\n'],
    ["with process.exitCode = 256 in the last exit listener", 'process.once("beforeExit", () => { process.on("exit", () => { process.stdout.write("a".repeat(100008) + "\\n"); process.exitCode = 256; }); });\n']
  ];
  for (const [name, source] of cases) {
    it(`${name}: still 1`, async () => {
      const preload = path.join(home, `late-exit-zero-${cases.findIndex(([other]) => other === name)}.mjs`);
      await writeFile(preload, source);
      const outFile = `${preload}.out`;
      const fd = openSync(outFile, "w");
      let status: number | null;
      try {
        status = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, CLI, "--version"], {
          cwd: home,
          stdio: ["ignore", fd, fd],
          timeout: 90_000,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_LATE_REPEAT_API_KEY: "aaaaaaaa" }
        }).status;
      } finally {
        closeSync(fd);
      }
      expect(readFileSync(outFile, "utf8")).not.toContain("aaaaaaaa");
      expect(status).toBe(1);
    }, TIMEOUT_MS);
  }
});

// fw107b r25 (review R25-BIN-ERROR-BYPASSES-PROTECTED-SPELLINGS): through the real bin, a passphrase-named value typed as
// an unknown command is not printed in the error the bin writes with its pre-mask writer.
describe("the bin's error report", () => {
  it("an unknown command equal to a passphrase-named environment value is printed as [redacted]", async () => {
    const outFile = path.join(home, "bin-error-output.txt");
    const fd = openSync(outFile, "w");
    let status: number | null;
    try {
      status = spawnSync(process.execPath, [CLI, "orchidfox-review"], {
        cwd: home,
        stdio: ["ignore", fd, fd],
        timeout: 90_000,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: home, TMPDIR: home, NO_COLOR: "1", OMEGA_REVIEW_PASSPHRASE: "orchidfox-review" }
      }).status;
    } finally {
      closeSync(fd);
    }
    const output = readFileSync(outFile, "utf8");
    expect(output).toContain("Unknown command");
    expect(output).not.toContain("orchidfox-review");
    expect(status).not.toBe(0);
  }, TIMEOUT_MS);
});

