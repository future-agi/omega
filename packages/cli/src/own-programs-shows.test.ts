/** Linux and macOS: what shows the person a page or a file is Omega's choice, so a project does not bring it. Nothing is started here. */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askTrustOfFolder, onlyInProject, spawnSyncForPerson } from "./own-programs.js";

vi.mock("node:child_process", async (original) => ({
  ...(await original<object>()),
  spawnSync: vi.fn(() => ({ status: 0 })),
}));
const started = vi.mocked(spawnSync);
let top: string;
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-shows-")));
  mkdirSync(path.join(top, "project/.git"), { recursive: true });
});
afterEach(() => {
  askTrustOfFolder(() => false);
  onlyInProject.clear();
  rmSync(top, { recursive: true, force: true });
});
const bin = (folder: string, name: string): string => {
  const dir = path.join(top, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
  return dir;
};
/** The program that is started, and its PATH. */
const start = (name: string, ...folders: string[]): readonly unknown[] => {
  spawnSyncForPerson(name, ["x"], {
    cwd: path.join(top, "project"),
    env: { PATH: folders.join(":") },
  });
  const [file, , options] = started.mock.lastCall!;
  return [file, options?.env?.["PATH"]];
};

it.skipIf(process.platform === "win32").each(["open", "xdg-open"])(
  "%s is not taken from a project that nobody trusted",
  (name) => {
    askTrustOfFolder(() => false, true);
    const [own, outside] = [bin("project/bin", name), bin("outside", name)];
    expect(start(name, own, outside)).toEqual([path.join(outside, name), outside]);
    expect(start(name, own)[0]).toBe(`/no-such-program/${name}`);
    askTrustOfFolder(() => true, true);
    expect(start(name, own)).toEqual([name, own]);
  },
);

it.skipIf(process.platform === "win32")("an editor is the person's, wherever it lies", () => {
  askTrustOfFolder(() => false, true);
  const [own, outside] = [bin("project/bin", "ed"), bin("outside", "ed")];
  expect(start("ed", own, outside)).toEqual(["ed", `${own}:${outside}`]);
});
