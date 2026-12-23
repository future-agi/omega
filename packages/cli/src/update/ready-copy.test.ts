// The copies inside one global npm install and the link that says which one starts. The omega here is a shell script
// npm would have linked (npm-install.test-helper.ts), so a probe really runs it.
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeNpmInstall } from "./npm-install.test-helper.js";
import {
  COPY_MARK,
  keepAsReady,
  keptCopyOf,
  lastingEntry,
  linkedCopy,
  npmCopyOf,
  npmPackageDir,
  READY_DIR,
  readyCopies,
  removeOldCopies,
  startVersionOf,
  startWith,
} from "./ready-copy.js";
import { defaultProbeVersion } from "./staged-install.js";

const PACKAGE = "@future-agi/omega";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installed(): { prefix: string; live: string; bin: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-ready-copy-")));
  roots.push(root);
  const prefix = path.join(root, "prefix");
  writeNpmInstall(prefix, "1.0.0");
  return { prefix, live: npmPackageDir(prefix, PACKAGE), bin: path.join(prefix, "bin", "omega") };
}

let made = 0;
/** A copy npm filled, moved in among the ready ones. */
function addReady(
  prefix: string,
  version: string,
  reports = version,
): ReturnType<typeof keepAsReady> {
  const staging = path.join(
    path.dirname(npmPackageDir(prefix, PACKAGE)),
    `.omega-update-1-aaaa${String((made += 1)).padStart(2, "0")}`,
  );
  mkdirSync(staging, { mode: 0o700 });
  writeFileSync(path.join(staging, COPY_MARK), "omega update staging directory\n");
  writeNpmInstall(staging, version, { versionLine: `echo ${reports}` });
  return keepAsReady(staging, prefix, PACKAGE, version);
}
const probe = (bin: string): string | undefined => defaultProbeVersion(bin, process.env);

describe("a ready copy", () => {
  it("starts through the link, and npm's own copy and its files stay as they are", () => {
    const { prefix, live, bin } = installed();
    const before = readdirSync(live);
    const copy = addReady(prefix, "1.1.0");
    expect(startVersionOf(prefix, PACKAGE)).toBe("1.0.0"); // making it ready alone changes nothing
    expect(startWith(copy, prefix, PACKAGE, probe)).toBeUndefined();
    expect(startVersionOf(prefix, PACKAGE)).toBe("1.1.0");
    expect(linkedCopy(prefix, PACKAGE)).toBe(copy.packageDir);
    expect(readlinkSync(bin).startsWith(`../lib/node_modules/${PACKAGE}/${READY_DIR}/1.1.0-`)).toBe(
      true,
    );
    expect(readdirSync(live).filter((name) => name !== READY_DIR)).toEqual(before);
    expect(lstatSync(copy.root).mode & 0o777).toBe(lstatSync(live).mode & 0o777); // another user of the prefix can start it
  });

  it("that does not answer from its place gives the link back", () => {
    const { prefix, bin } = installed();
    const before = readlinkSync(bin);
    expect(startWith(addReady(prefix, "1.1.0", "0.0.0"), prefix, PACKAGE, probe)).toEqual({
      why: "the new copy did not start from its place (it reported 0.0.0)",
      broken: true,
    });
    expect(readlinkSync(bin)).toBe(before);
    expect(probe(bin)).toBe("1.0.0");
  });

  it("leaves a command alone that npm did not link", () => {
    const { prefix, bin } = installed();
    rmSync(bin);
    writeFileSync(bin, "#!/bin/sh\necho mine\n", { mode: 0o755 });
    expect(startWith(addReady(prefix, "1.1.0"), prefix, PACKAGE, probe)).toMatchObject({
      why: expect.stringContaining("is not the link npm made") as string,
      broken: false,
    });
    expect(lstatSync(bin).isFile()).toBe(true);
  });

  it("is not blamed when the folder of the command cannot be written", () => {
    const { prefix, bin } = installed();
    const ready = addReady(prefix, "1.1.0");
    chmodSync(path.dirname(bin), 0o555);
    const failed = startWith(ready, prefix, PACKAGE, probe);
    chmodSync(path.dirname(bin), 0o755);
    expect(failed).toEqual({
      why: `the omega command ${bin} could not be changed (EACCES)`,
      broken: false,
    });
    expect(probe(bin)).toBe("1.0.0");
  });

  it("belongs to the install it lies in, and a service file names the install's command", () => {
    const { prefix, live, bin } = installed();
    const copy = addReady(prefix, "1.1.0");
    expect(npmCopyOf(copy.packageDir, PACKAGE)).toBe(live);
    expect(npmCopyOf(live, PACKAGE)).toBe(live);
    expect(lastingEntry(path.join(copy.packageDir, "omega.mjs"))).toBe(bin);
    expect(lastingEntry(path.join(live, "omega.mjs"))).toBe(path.join(live, "omega.mjs"));
  });

  it("is found again by its version, npm's own copy first", () => {
    const { prefix, live } = installed();
    const copy = addReady(prefix, "1.1.0");
    expect(keptCopyOf(prefix, PACKAGE, "1.0.0")?.packageDir).toBe(live);
    expect(keptCopyOf(prefix, PACKAGE, "1.1.0")?.packageDir).toBe(copy.packageDir);
    expect(keptCopyOf(prefix, PACKAGE, "1.2.0")).toBeUndefined();
  });
});

describe("removing old copies", () => {
  const long = (root: string): void => {
    writeFileSync(path.join(root, "retired"), "");
    // ten minutes and more ago
    const when = new Date(Date.now() - 3_600_000);
    utimesSync(path.join(root, "retired"), when, when);
  };

  it("removes one only when it was left long ago, nothing runs from it and it is omega's", () => {
    const { prefix } = installed();
    const [a, b, c, d, e] = ["1.1.0", "1.2.0", "1.3.0", "1.4.0", "1.5.0"].map((version) =>
      addReady(prefix, version),
    ) as [KeptRoot, KeptRoot, KeptRoot, KeptRoot, KeptRoot];
    expect(startWith(a, prefix, PACKAGE, probe)).toBeUndefined(); // a: the one in use
    long(a.root);
    long(b.root); // b: long ago
    long(c.root); // c: long ago, but a window runs from it
    rmSync(path.join(e.root, COPY_MARK)); // e: not proved to be omega's
    long(e.root);
    expect(removeOldCopies(prefix, PACKAGE, (dir) => dir === c.packageDir)).toBe(3);
    expect([a, b, c, d, e].map((copy) => existsSync(copy.root))).toEqual([
      true,
      false,
      true,
      true,
      true,
    ]);
    expect(existsSync(path.join(d.root, "retired"))).toBe(true); // d: left now, so it goes later
  });

  it("keeps all of them while the link cannot be read", () => {
    const { prefix, bin } = installed();
    const copy = addReady(prefix, "1.1.0");
    long(copy.root);
    rmSync(bin);
    expect(removeOldCopies(prefix, PACKAGE, () => false)).toBe(1);
    expect(existsSync(copy.root)).toBe(true);
  });

  it("that cannot delete everything leaves no version a rollback could use, and does not count it", () => {
    const { prefix } = installed();
    const copy = addReady(prefix, "1.1.0");
    long(copy.root);
    const stuck = path.join(copy.root, "bin");
    chmodSync(stuck, 0o555);
    try {
      expect(removeOldCopies(prefix, PACKAGE, () => false)).toBe(0);
      expect(existsSync(copy.root)).toBe(true);
      expect(keptCopyOf(prefix, PACKAGE, "1.1.0")).toBeUndefined();
    } finally {
      chmodSync(stuck, 0o755);
    }
    expect(removeOldCopies(prefix, PACKAGE, () => false)).toBe(0); // the next clean-up finishes it
    expect(existsSync(copy.root)).toBe(false);
  });

  it("finishes one that was removed half way", () => {
    const { prefix } = installed();
    const copy = addReady(prefix, "1.1.0");
    long(copy.root);
    rmSync(path.join(copy.packageDir, "package.json"));
    expect(readyCopies(prefix, PACKAGE).map((left) => left.version)).toEqual([""]);
    expect(removeOldCopies(prefix, PACKAGE, () => false)).toBe(0);
    expect(existsSync(copy.root)).toBe(false);
  });
});
type KeptRoot = ReturnType<typeof keepAsReady>;
