import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PrivateFileScreenError, PrivateFileUnsafePathError, PrivateFileWriteError,
  writePrivateFileAtomic
} from "./private-file-write.js";

const probe = vi.hoisted(() => ({
  fault: "", faultHits: 0, events: [] as string[],
  privateBeforeBytes: false, exclusiveOpen: false, directoryNoFollow: false, swapParent: false
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const wrap = <T extends (...args: never[]) => unknown>(name: string, operation: T): T =>
    new Proxy(operation, {
      apply(target, receiver, args) {
        const isFd = typeof args[0] === "number";
        const info = isFd ? actual.fstatSync(args[0]) : undefined;
        const kind = info?.isDirectory() ? "directory" : "file";
        const event = isFd ? `${kind}-${name}` : name;
        probe.events.push(event);
        if (name === "writeFileSync" && isFd) {
          probe.privateBeforeBytes = info!.isFile() && (info!.mode & 0o777) === 0o600;
        }
        if (probe.fault === event) {
          probe.faultHits += 1;
          probe.fault = "";
          // Close first when simulating a close error, avoiding a leaked test descriptor.
          if (name === "closeSync") Reflect.apply(target, receiver, args);
          throw new Error("PW-INJECTED");
        }
        const result = Reflect.apply(target, receiver, args);
        if (name === "fstatSync" && kind === "file" && probe.fault === "mode") {
          probe.faultHits += 1;
          probe.fault = "";
          return Object.assign(result, { mode: 0o100644 });
        }
        if (name === "openSync") {
          const opened = actual.fstatSync(result);
          const flags = args[1] as number;
          if (opened.isDirectory()) {
            probe.directoryNoFollow = (flags & actual.constants.O_NOFOLLOW) !== 0;
            if (probe.swapParent) {
              probe.swapParent = false;
              actual.renameSync(args[0], `${args[0]}-moved`);
              actual.mkdirSync(args[0], { mode: 0o700 });
            }
          } else {
            const required = actual.constants.O_CREAT | actual.constants.O_EXCL | actual.constants.O_NOFOLLOW;
            if ((flags & actual.constants.O_CREAT) !== 0) {
              probe.exclusiveOpen = (flags & required) === required;
            } else {
              // Retaining the staging descriptor must not erase the creation observation.
              const retained = actual.constants.O_NOFOLLOW | actual.constants.O_NONBLOCK;
              probe.exclusiveOpen = probe.exclusiveOpen && (flags & retained) === retained &&
                (flags & (actual.constants.O_EXCL | actual.constants.O_TRUNC)) === 0;
            }
          }
        }
        return result;
      }
    });
  return {
    ...actual,
    openSync: wrap("openSync", actual.openSync),
    fchmodSync: wrap("fchmodSync", actual.fchmodSync),
    fstatSync: wrap("fstatSync", actual.fstatSync),
    writeFileSync: wrap("writeFileSync", actual.writeFileSync),
    fsyncSync: wrap("fsyncSync", actual.fsyncSync),
    closeSync: wrap("closeSync", actual.closeSync),
    renameSync: wrap("renameSync", actual.renameSync)
  };
});
function caught(operation: () => void): unknown {
  try { operation(); return undefined; } catch (error) { return error; }
}

// Real POSIX modes, links and directory fsync are the contract under test.
describe.skipIf(process.platform === "win32")("PW", () => {
  let root: string;
  let home: string;
  let file: string;
  let needle: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), "omega-private-write-"));
    home = path.join(root, "home");
    fs.mkdirSync(home, { mode: 0o700 });
    file = path.join(home, "case.json");
    needle = ["fixture", randomUUID(), randomUUID()].join("-");
    Object.assign(probe, { fault: "", faultHits: 0, events: [], privateBeforeBytes: false,
      exclusiveOpen: false, directoryNoFollow: false, swapParent: false });
  });
  afterEach(() => {
    probe.fault = "";
    probe.swapParent = false;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const noTemps = (): boolean => fs.readdirSync(home).every((name) => name === "case.json");
  const includesNeedle = (target: string): boolean => fs.readFileSync(target, "utf8").includes(needle);

  it("PW-A1", () => {
    let screened = false;
    const error = caught(() => writePrivateFileAtomic(file, needle, { screen(bytes) {
      screened = Buffer.from(bytes).toString("utf8") === needle;
      throw new PrivateFileScreenError();
    } }));
    expect(screened, "PW-A screen receives final bytes").toBe(true);
    expect(error instanceof PrivateFileScreenError, "PW-A typed refusal").toBe(true);
    expect(fs.readdirSync(home).length === 0, "PW-A no filesystem artifacts").toBe(true);
    expect(probe.events.length === 0, "PW-A screen precedes opens").toBe(true);
  });
  it("PW-A2", () => {
    const error = caught(() => writePrivateFileAtomic(file, needle, { screen() { throw new Error(needle); } }));
    expect(error instanceof PrivateFileScreenError, "PW-A2 typed screen error").toBe(true);
    expect(!String(error).includes(needle), "PW-A2 fixed diagnostic").toBe(true);
    expect(fs.readdirSync(home).length === 0, "PW-A2 no filesystem artifacts").toBe(true);
  });
  it("PW-B1", () => {
    writePrivateFileAtomic(file, needle);
    const events = [...probe.events];
    expect(includesNeedle(file), "PW-B round trip").toBe(true);
    expect((fs.statSync(file).mode & 0o777) === 0o600, "PW-B final private").toBe(true);
    expect(probe.privateBeforeBytes, "PW-B private before bytes").toBe(true);
    expect(probe.exclusiveOpen && probe.directoryNoFollow, "PW-B exclusive nofollow opens").toBe(true);
    const position = (event: string): number => events.indexOf(event);
    for (const [first, second] of [
      ["file-fchmodSync", "file-writeFileSync"], ["file-fstatSync", "file-writeFileSync"],
      ["file-writeFileSync", "file-fsyncSync"], ["file-fsyncSync", "renameSync"],
      ["renameSync", "directory-fsyncSync"]
    ] as const) {
      expect(position(first) >= 0 && position(first) < position(second), "PW-B ordered persistence").toBe(true);
    }
    expect(noTemps(), "PW-B no temp remains").toBe(true);
  });
  it("PW-B2", () => {
    const bytes = Buffer.from(needle);
    writePrivateFileAtomic(file, bytes, { screen(screened) { screened.fill(0); bytes.fill(0); } });
    expect(includesNeedle(file), "PW-B2 snapshot cannot change").toBe(true);
  });
  it("PW-B3", () => {
    fs.rmdirSync(home);
    writePrivateFileAtomic(file, needle);
    expect((fs.statSync(home).mode & 0o777) === 0o700, "PW-B3 creates private parent").toBe(true);
    expect(includesNeedle(file), "PW-B3 missing parent round trip").toBe(true);
  });
  for (const fault of ["file-fchmodSync", "file-fstatSync", "mode", "file-writeFileSync",
    "file-fsyncSync", "file-closeSync", "renameSync"]) {
    it(`PW-C-${fault}`, () => {
      fs.writeFileSync(file, "{}", { mode: 0o600 });
      probe.fault = fault;
      const error = caught(() => writePrivateFileAtomic(file, needle));
      expect(probe.faultHits === 1, "PW-C fault exercised").toBe(true);
      expect(error instanceof PrivateFileWriteError, "PW-C typed failure").toBe(true);
      expect(!includesNeedle(file), "PW-C original unchanged").toBe(true);
      expect(noTemps(), "PW-C temp removed").toBe(true);
      if (["file-fchmodSync", "file-fstatSync", "mode"].includes(fault)) {
        expect(!probe.events.includes("file-writeFileSync"), "PW-C validation before bytes").toBe(true);
      }
    });
  }
  for (const fault of ["directory-fsyncSync", "directory-closeSync"]) {
    it(`PW-D-${fault}`, () => {
      probe.fault = fault;
      const error = caught(() => writePrivateFileAtomic(file, needle));
      expect(probe.faultHits === 1, "PW-D fault exercised").toBe(true);
      expect(error instanceof PrivateFileWriteError, "PW-D never claim durable success").toBe(true);
      expect((fs.statSync(file).mode & 0o777) === 0o600, "PW-D installed inode private").toBe(true);
      expect(noTemps(), "PW-D no temp remains").toBe(true);
    });
  }
  it("PW-E1", () => {
    const target = path.join(root, "target");
    fs.writeFileSync(target, "{}", { mode: 0o600 });
    fs.symlinkSync(target, file);
    const error = caught(() => writePrivateFileAtomic(file, needle));
    expect(error instanceof PrivateFileUnsafePathError, "PW-E1 typed refusal").toBe(true);
    expect(!includesNeedle(target), "PW-E1 target untouched").toBe(true);
    expect(fs.lstatSync(file).isSymbolicLink(), "PW-E1 link retained").toBe(true);
    expect(noTemps(), "PW-E1 no temp remains").toBe(true);
  });
  it("PW-E2", () => {
    fs.chmodSync(home, 0o755);
    const error = caught(() => writePrivateFileAtomic(file, needle));
    expect(error instanceof PrivateFileUnsafePathError, "PW-E2 typed refusal").toBe(true);
    expect(fs.readdirSync(home).length === 0, "PW-E2 no write in loose parent").toBe(true);
  });
  it("PW-E3", () => {
    probe.swapParent = true;
    const error = caught(() => writePrivateFileAtomic(file, needle));
    expect(error instanceof PrivateFileUnsafePathError, "PW-E3 inode race refused").toBe(true);
    expect(fs.readdirSync(home).length === 0, "PW-E3 replacement empty").toBe(true);
    expect(fs.readdirSync(`${home}-moved`).length === 0, "PW-E3 original empty").toBe(true);
    expect(!probe.events.includes("file-writeFileSync"), "PW-E3 no bytes written").toBe(true);
  });
});
