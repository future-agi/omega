import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_TOKEN_FILE_MAX_BYTES, readLocalTokenFile, tokenFileOf } from "./local-record.js";

// The deployment's token file is read only as a regular file of at most LOCAL_TOKEN_FILE_MAX_BYTES, after an lstat: a symlink
// (to /dev/zero, say), a FIFO, a directory or a larger file is not read. Synthetic marker tokens only.
const MARKER = "synthetic-marker-token-file-r3";
let root: string, file: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-token-file-read-"));
  file = tokenFileOf(root, "sample");
  mkdirSync(path.dirname(file), { recursive: true });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("readLocalTokenFile", () => {
  it("reads a regular token file as written", () => {
    writeFileSync(file, `${MARKER}\n`);
    expect(readLocalTokenFile(root, "sample")).toBe(`${MARKER}\n`);
  });
  it("reads a file of exactly the bound", () => {
    writeFileSync(file, "x".repeat(LOCAL_TOKEN_FILE_MAX_BYTES));
    expect(readLocalTokenFile(root, "sample")).toHaveLength(LOCAL_TOKEN_FILE_MAX_BYTES);
  });
  it("does not read a file over the bound", () => {
    writeFileSync(file, "x".repeat(LOCAL_TOKEN_FILE_MAX_BYTES + 1));
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
  });
  it("does not read through a symlink, even to a regular file", () => {
    writeFileSync(path.join(root, "elsewhere"), MARKER);
    symlinkSync(path.join(root, "elsewhere"), file);
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
  });
  it.skipIf(process.platform === "win32")("does not read a symlink to /dev/zero", () => {
    symlinkSync("/dev/zero", file);
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
  });
  it.skipIf(process.platform === "win32")("does not open a FIFO (no writer: it returns at once)", () => {
    expect(spawnSync("mkfifo", [file]).status).toBe(0);
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
  });
  it("does not read a directory or a missing file", () => {
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
    mkdirSync(file);
    expect(readLocalTokenFile(root, "sample")).toBeUndefined();
  });
});
