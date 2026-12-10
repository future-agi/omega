// `omega dev --token-file`, end to end: the BUILT CLI as a real OS process serving a one-node workflow module
// (no run executes, so no model is involved). A start whose token file cannot be written ends (it never keeps
// serving), a symbolic link is refused, and an existing file is replaced by a new owner-only one.
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, killDevs, removeTempDirs, spawnDev, startDev, tempDir } from "./dev-cli.js";

beforeAll(() => {
  if (!existsSync(cli)) throw new Error(`The token-file e2e drives the built CLI; build it first (pnpm --filter "@omega/cli..." build): ${cli} is missing`);
});
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

/** A directory holding one workflow module (HOME and XDG go beside it), and that module's path. */
async function moduleProject(name: string): Promise<{ readonly project: string; readonly module: string }> {
  const project = path.join(await tempDir(name), "project");
  mkdirSync(project);
  const module = path.join(project, "workflow.mjs");
  writeFileSync(module, "export default { id: 'token-file', name: 'Token file', nodes: [{ id: 'input', kind: 'input' }], edges: [] };\n");
  return { project, module };
}

describe("omega dev --token-file (built CLI)", () => {
  // A start that fails must end on its own: if it kept serving, `exited` would never settle and the test times out.
  it("a token file that cannot be written ends omega dev with exit 1 and the reason; it never keeps serving", async () => {
    const { project, module } = await moduleProject("token-unwritable");
    const dev = spawnDev(project, ["--workflow", module, "--token-file", path.join(path.dirname(project), "no-such-dir", "studio.key")]);
    expect(await dev.exited).toEqual({ code: 1, signal: null });
    expect(dev.stderr()).toContain("could not be written (ENOENT)");
    // It printed no link: nothing was ever announced as serving.
    expect(dev.stdout()).not.toContain("#t=");
  }, 90_000);

  it("a token file that is a symbolic link is refused; its target keeps its content and mode", async () => {
    const { project, module } = await moduleProject("token-symlink");
    const target = path.join(path.dirname(project), "notes.txt");
    writeFileSync(target, "keep me\n");
    chmodSync(target, 0o644);
    const tokenFile = path.join(path.dirname(project), "studio.key");
    symlinkSync(target, tokenFile);
    const dev = spawnDev(project, ["--workflow", module, "--token-file", tokenFile]);
    expect(await dev.exited).toEqual({ code: 1, signal: null });
    expect(dev.stderr()).toContain("is a symbolic link");
    expect(readFileSync(target, "utf8")).toBe("keep me\n");
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(lstatSync(tokenFile).isSymbolicLink()).toBe(true);
  }, 90_000);

  it("an existing token file is replaced by a new owner-only file; the old one never holds the token; it goes away on stop", async () => {
    const { project, module } = await moduleProject("token-existing");
    const tokenFile = path.join(path.dirname(project), "studio.key");
    writeFileSync(tokenFile, "an older key\n");
    chmodSync(tokenFile, 0o644);
    // A second name for the existing file: whatever is written into that file shows here.
    const oldFile = path.join(path.dirname(project), "old-key");
    linkSync(tokenFile, oldFile);
    const dev = await startDev(project, ["--workflow", module, "--token-file", tokenFile]);
    expect(readFileSync(tokenFile, "utf8").trim()).toBe(dev.token);
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(tokenFile).ino).not.toBe(statSync(oldFile).ino);
    expect(readFileSync(oldFile, "utf8")).toBe("an older key\n");
    expect(statSync(oldFile).mode & 0o777).toBe(0o644);
    dev.child.kill("SIGTERM");
    expect(await dev.exited).toEqual({ code: 0, signal: null });
    expect(existsSync(tokenFile)).toBe(false);
    expect(readFileSync(oldFile, "utf8")).toBe("an older key\n");
  }, 90_000);
});
