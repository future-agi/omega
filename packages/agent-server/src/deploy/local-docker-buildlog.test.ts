import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import type { DockerRunner } from "./docker-runner.js";
import { keepRevisionLog, lastLogLine, LOCAL_BUILD_LOG_MAX_BYTES, maskRevisionOutput, readLocalBuildLog, readRevisionLog } from "./local-docker-buildlog.js";
import { buildProjectImage } from "./local-images.js";
import { recordDirectory } from "./local-record.js";

// A docker double that prints build lines through onLine; no daemon.
let root: string, directory: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-buildlog-")));
  directory = recordDirectory(root, "sample");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const bundle = { archive: Buffer.from("x"), sha256: "a".repeat(64) } as unknown as ProjectBundle;
const plan = (revision: number, extra: object = {}) => ({ image: `omega-deploy-sample:r${revision}`, from: "runtime:1", name: "sample", revision, studio: false, prefix: "omega-deploy", ...extra });
const printing = (lines: readonly string[], fail = false): DockerRunner => async (_args, options) => {
  for (const line of lines) options?.onLine?.(line);
  return fail ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout: "", stderr: "" };
};

describe("the per-revision local build log", () => {
  it("LOGS-LOCAL-BUILD-RECORDED keeps a deployment build's output beside the record (0600), also when the build fails, and the progress log callback still works", async () => {
    const seen: string[] = [];
    await buildProjectImage(printing(["Step 1/3", "Step 2/3", "done"]), root, bundle, plan(1), (line) => seen.push(line));
    const file = path.join(directory, "build-r1.log");
    expect(readFileSync(file, "utf8")).toBe("Step 1/3\nStep 2/3\ndone\n");
    expect(lstatSync(file).mode & 0o777).toBe(0o600);
    expect(seen).toEqual(seen.filter((line) => typeof line === "string")); // the progress log still runs; it filters, the kept log does not
    await expect(buildProjectImage(printing(["Step 1/1", "npm ERR! bad"], true), root, bundle, plan(2))).rejects.toThrow();
    expect(readFileSync(path.join(directory, "build-r2.log"), "utf8")).toBe("Step 1/1\nnpm ERR! bad\n");
  });

  it("LOGS-LOCAL-BUILD-RECORDED keeps no log for a build that is not the deployment's own (omega deploy build, labelled)", async () => {
    await buildProjectImage(printing(["Step 1/1"]), root, bundle, plan(3, { labels: { "org.omega.deploy.built-from": "x" } }));
    expect(() => lstatSync(path.join(directory, "build-r3.log"))).toThrow();
  });

  it("LOGS-LOCAL-BUILD-BOUNDED keeps only the last 2 MiB of a long build", async () => {
    const lines = Array.from({ length: 40_000 }, (_x, i) => `line ${String(i).padStart(6, "0")} ${"x".repeat(100)}`);
    await buildProjectImage(printing(lines), root, bundle, plan(4));
    const text = readFileSync(path.join(directory, "build-r4.log"), "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LOCAL_BUILD_LOG_MAX_BYTES);
    expect(text.endsWith(`line 039999 ${"x".repeat(100)}\n`)).toBe(true);
    expect(text.startsWith("line 000000")).toBe(false);
  });

  it("LOGS-LOCAL-BUILD-SYMLINK-REFUSED reads nothing through a link, and reports a missing log as not kept", () => {
    writeFileSync(path.join(root, "outside.log"), "secret\n");
    symlinkSync(path.join(root, "outside.log"), path.join(directory, "build-r5.log"));
    expect(() => readLocalBuildLog({ projectRoot: root, name: "sample", revision: 5 })).toThrow(/not a regular file|refused/);
    expect(() => readLocalBuildLog({ projectRoot: root, name: "sample", revision: 6 })).toThrow("no build log was kept for revision 6");
  });
});

describe("a failed revision's kept log", () => {
  const kept = () => path.join(directory, "revision-r7.log");

  it("LOGS-LOCAL-REVISION-MULTIBYTE-CUT keeps at most 2 MiB when the cut falls inside a character, and the log stays readable", () => {
    // 4-byte characters after one ASCII byte: the newest 2 MiB starts inside a character.
    const text = `a${"\u{1F600}".repeat(LOCAL_BUILD_LOG_MAX_BYTES / 4 + 8)}\nlast line\n`;
    expect(keepRevisionLog(root, "sample", 7, text)).toBe(true);
    expect(lstatSync(kept()).size).toBeLessThanOrEqual(LOCAL_BUILD_LOG_MAX_BYTES);
    const lines = readRevisionLog(root, "sample", 7);
    expect(lines?.at(-1)).toBe("last line");
    expect(lines?.[0]?.includes("\uFFFD")).toBe(false);
  });

  it("LOGS-LOCAL-REVISION-STALE-TMP keeps the log when a temporary file from an earlier run of this pid is left over", () => {
    writeFileSync(`${kept()}.${process.pid}.tmp`, "left over\n");
    expect(keepRevisionLog(root, "sample", 7, "Error: boom\n")).toBe(true);
    expect(readRevisionLog(root, "sample", 7)).toEqual(["Error: boom"]);
    expect(() => lstatSync(`${kept()}.${process.pid}.tmp`)).toThrow();
  });
  it("LOGS-LOCAL-REVISION-PRIVATE is kept owner-only (0600)", () => {
    expect(keepRevisionLog(root, "sample", 7, "Error: boom\n")).toBe(true);
    expect(lstatSync(kept()).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.getuid?.() === 0)("LOGS-LOCAL-REVISION-CREATE-ONLY never writes through a temporary file it could not remove first", () => {
    // A temporary file that stays (its directory is read-only): the create-only write refuses it, so its bytes are untouched.
    const temporary = `${kept()}.${process.pid}.tmp`;
    writeFileSync(temporary, "not ours\n", { mode: 0o600 });
    chmodSync(directory, 0o500);
    try {
      expect(keepRevisionLog(root, "sample", 7, "Error: boom\n")).toBe(false);
      expect(readFileSync(temporary, "utf8")).toBe("not ours\n");
    } finally { chmodSync(directory, 0o700); }
  });

  it("LOGS-LOCAL-REVISION-SYMLINK-REFUSED reads nothing through a link", () => {
    writeFileSync(path.join(root, "outside.log"), "secret\n");
    symlinkSync(path.join(root, "outside.log"), kept());
    expect(readRevisionLog(root, "sample", 7)).toBeUndefined();
  });

  it("LOGS-LOCAL-REVISION-BOUNDED keeps the newest 2 MiB and reads no larger file", () => {
    const lines = Array.from({ length: 40_000 }, (_x, i) => `line ${String(i).padStart(6, "0")} ${"x".repeat(100)}`);
    expect(keepRevisionLog(root, "sample", 7, `${lines.join("\n")}\n`)).toBe(true);
    expect(lstatSync(kept()).size).toBeLessThanOrEqual(LOCAL_BUILD_LOG_MAX_BYTES);
    const read = readRevisionLog(root, "sample", 7)!;
    expect(read.at(-1)).toBe(`line 039999 ${"x".repeat(100)}`);
    expect(read[0]?.startsWith("line 000000")).toBe(false);
    rmSync(kept());
    writeFileSync(kept(), "x".repeat(LOCAL_BUILD_LOG_MAX_BYTES + 1), { mode: 0o600 });
    expect(readRevisionLog(root, "sample", 7)).toBeUndefined();
  });

  it("LOGS-LOCAL-LAST-LINE is the last non-empty line, without colours or control characters, at most 200 characters", () => {
    expect(lastLogLine("first\n\u001b[31mError: boom\u001b[0m\r\n\n  \n")).toBe("Error: boom");
    expect(lastLogLine("bell\u0007 and\u009b C1\n")).toBe("bell and C1");
    const long = lastLogLine(`${"y".repeat(250)}\n`)!;
    expect(long).toHaveLength(200);
    expect(long.endsWith("\u2026")).toBe(true);
    expect(lastLogLine(`${"z".repeat(200)}\n`)).toBe("z".repeat(200));
    expect(lastLogLine("\n \n")).toBeUndefined();
  });
});

describe("a failed revision's kept log is masked before it is cut", () => {
  it("LOGS-LOCAL-REVISION-MASK-BEFORE-CUT a secret value the 2 MiB cut falls inside leaves no part of it in the file", () => {
    const planted = "planted-secret-0123456789abcdefg";
    // The newest 2 MiB starts in the middle of the planted value: masking after the cut would keep its second half.
    const tail = `\n${"y".repeat(LOCAL_BUILD_LOG_MAX_BYTES - 17)}\n`;
    const text = `${"x".repeat(100)}${planted}${tail}`;
    const keep = Reflect.apply(keepRevisionLog, undefined, [root, "sample", 8, text, [planted]]) as boolean;
    expect(keep).toBe(true);
    const bytes = readFileSync(path.join(directory, "revision-r8.log"));
    expect(bytes.includes(Buffer.from(planted.slice(20)))).toBe(false);
    expect(bytes.byteLength).toBeLessThanOrEqual(LOCAL_BUILD_LOG_MAX_BYTES);
  });
});

describe("a failed revision's output masks the deploy's own short secret values", () => {
  // Synthetic values only.
  it("LOGS-LOCAL-REVISION-MASK-SHORT a value of 4 to 7 characters the deploy holds is masked, which the shared redactor leaves", () => {
    expect(maskRevisionOutput("key s3cr6t refused; pin 9k2q ok", ["s3cr6t", "9k2q"])).toBe("key [redacted] refused; pin [redacted] ok");
    // Under 4 characters a value is left: it would mask too much ordinary text.
    expect(maskRevisionOutput("abc stays", ["abc"])).toBe("abc stays");
  });

  it("LOGS-LOCAL-REVISION-MASK-LONGEST-FIRST a value that starts another is replaced after it, so no part of the longer one is left", () => {
    expect(maskRevisionOutput("token ab12cd3 here", ["ab12", "ab12cd3"])).toBe("token [redacted] here");
  });

  it("a kept log holds no short secret value", () => {
    expect(keepRevisionLog(root, "sample", 2, "booting with s3cr6t set\n", ["s3cr6t"])).toBe(true);
    const bytes = readFileSync(path.join(directory, "revision-r2.log"));
    expect(bytes.includes(Buffer.from("s3cr6t"))).toBe(false);
    expect(bytes.toString("utf8")).toBe("booting with [redacted] set\n");
  });
});
