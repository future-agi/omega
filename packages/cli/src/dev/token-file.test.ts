// `omega dev --token-file`, the file write alone: real files in a temp directory, nothing mocked.
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeStudioTokenFile } from "./token-file.js";

const TOKEN = "k".repeat(43);
const dirs: string[] = [];

async function tempDirectory(): Promise<string> {
  const root = path.join(process.cwd(), ".omega", "studio-cli-tests-");
  await mkdir(path.dirname(root), { recursive: true });
  const dir = await mkdtemp(root);
  dirs.push(dir);
  return dir;
}

afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("writeStudioTokenFile", () => {
  it("creates a new owner-only file holding the token", async () => {
    const dir = await tempDirectory();
    const file = path.join(dir, "studio.key");
    writeStudioTokenFile(file, TOKEN);
    expect(await readFile(file, "utf8")).toBe(`${TOKEN}\n`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(dir)).toEqual(["studio.key"]);
  });

  it("refuses a symbolic link and never writes its target", async () => {
    const dir = await tempDirectory();
    const target = path.join(dir, "notes.txt");
    await writeFile(target, "keep me\n");
    await chmod(target, 0o644);
    const file = path.join(dir, "studio.key");
    await symlink(target, file);
    expect(() => writeStudioTokenFile(file, TOKEN)).toThrow("is a symbolic link");
    expect(await readFile(target, "utf8")).toBe("keep me\n");
    expect((await stat(target)).mode & 0o777).toBe(0o644);
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    expect((await readdir(dir)).sort()).toEqual(["notes.txt", "studio.key"]);
  });

  it("replaces an existing file with a new one: the old file never holds the token, not even briefly at its old mode", async () => {
    const dir = await tempDirectory();
    const file = path.join(dir, "studio.key");
    await writeFile(file, "an older key\n");
    await chmod(file, 0o644);
    // A second name for the existing file: whatever is written into that file shows here.
    const oldFile = path.join(dir, "old-key");
    await link(file, oldFile);
    writeStudioTokenFile(file, TOKEN);
    expect(await readFile(file, "utf8")).toBe(`${TOKEN}\n`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(file)).ino).not.toBe((await stat(oldFile)).ino);
    expect(await readFile(oldFile, "utf8")).toBe("an older key\n");
    expect((await stat(oldFile)).mode & 0o777).toBe(0o644);
  });

  it("throws when the directory does not exist, and when the name is a directory, leaving no temp file", async () => {
    const dir = await tempDirectory();
    expect(() => writeStudioTokenFile(path.join(dir, "missing", "studio.key"), TOKEN)).toThrow("could not be written (ENOENT)");
    await mkdir(path.join(dir, "taken"));
    expect(() => writeStudioTokenFile(path.join(dir, "taken"), TOKEN)).toThrow("could not be written");
    expect(await readdir(dir)).toEqual(["taken"]);
    expect(await readdir(path.join(dir, "taken"))).toEqual([]);
  });
});
