import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it, expect } from "vitest";
import { StudioDevStore } from "./dev-store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function directory(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "studio-file-mode-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function open(location: string): Promise<StudioDevStore> {
  const store = await StudioDevStore.open({ location });
  cleanups.push(() => store.close());
  return store;
}

const mode = (file: string) => statSync(file).mode & 0o777;

describe.skipIf(process.platform === "win32")("Studio database file permissions", () => {
  it("creates a custom store and its WAL sidecars as 0600 under umask 022 without chmodding the project", async () => {
    const project = path.join(directory(), "project");
    mkdirSync(project, { mode: 0o755 });
    chmodSync(project, 0o755);
    const location = path.join(project, "custom.sqlite");
    const previous = process.umask(0o022);
    try {
      await open(location);
      for (const file of [location, `${location}-wal`, `${location}-shm`]) {
        expect(existsSync(file)).toBe(true);
        expect(mode(file)).toBe(0o600);
      }
      expect(mode(project)).toBe(0o755);
    } finally { process.umask(previous); }
  });

  it("tightens an existing owned database and existing WAL sidecars before reopening", async () => {
    const location = path.join(directory(), "existing.sqlite");
    const first = await open(location);
    first.sqlite.exec("CREATE TABLE permission_marker (value TEXT); INSERT INTO permission_marker VALUES ('retained');");
    const files = [location, `${location}-wal`, `${location}-shm`];
    for (const file of files) chmodSync(file, 0o644);
    const second = await open(location);
    for (const file of files) expect(mode(file)).toBe(0o600);
    expect(second.sqlite.prepare("SELECT value FROM permission_marker").get()?.value).toBe("retained");
  });

  it("does not follow a database symlink or chmod its target", async () => {
    const dir = directory();
    const location = path.join(dir, "original.sqlite");
    const store = await open(location);
    store.close();
    chmodSync(location, 0o644);
    const alias = path.join(dir, "alias.sqlite");
    symlinkSync(location, alias);
    await expect(StudioDevStore.open({ location: alias })).rejects.toThrow();
    expect(mode(location)).toBe(0o644);
  });
});
