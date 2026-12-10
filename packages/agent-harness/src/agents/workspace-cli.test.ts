import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const repo = fileURLToPath(new URL("../../../..", import.meta.url));
const dirs: string[] = [];
async function fixture() {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-workspace-cli-")));
  dirs.push(dir);
  const home = path.join(dir, "home");
  await mkdir(home);
  return { dir, env: { PATH: path.dirname(process.execPath), HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_GLOBAL: path.join(dir, "empty-gitconfig"), CI: "1", NO_UPDATE_NOTIFIER: "1" } };
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function expectedMessage(root: string): string {
  return `workspaceRoot must be an existing directory, not a symlink: ${JSON.stringify(root)}. `
    + `If a file or symlink blocks the path, choose another path; create the directory first, e.g. mkdir -p '${root.replace(/'/g, "'\\''")}'`;
}

const entries = [
  { name: "omega-agents", bin: path.join(repo, "packages/agent-harness/dist/omega-agents-cli.js"), prefix: [] },
  { name: "omega agents", bin: path.join(repo, "packages/cli/dist/index.js"), prefix: ["agents"] }
];
describe.each(entries)("$name workspace validation", ({ bin, prefix }) => {
  it.each(["missing", "file", "non-directory ancestor"])("names the %s workspace and a repair while retaining exit 2", async (kind) => {
    const { dir, env } = await fixture();
    const occupied = path.join(dir, "workspace file");
    if (kind !== "missing") await writeFile(occupied, "leave this file intact");
    const root = kind === "missing" ? path.join(dir, "owner's workspace/nested")
      : kind === "file" ? occupied : path.join(occupied, "nested");
    const run = exec(process.execPath, [bin, ...prefix, "run", "workspace check", "--model", "echo", "--workspace", root], { env, cwd: dir });
    await expect(run).rejects.toMatchObject({ code: 2, stdout: "", stderr: expect.stringContaining(`omega-agents: ${expectedMessage(root)}\n`) });
    if (kind === "missing") await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
    else expect(await readFile(occupied, "utf8")).toBe("leave this file intact");
  }, 20_000);
});

it("the printed mkdir command creates a missing path containing spaces, quotes and shell metacharacters", async () => {
  const { dir, env } = await fixture();
  const root = path.join(dir, "owner's workspace $HOME; `echo nope` $(echo nope)", "nested");
  const bin = entries[0]!.bin;
  const args = [bin, "run", "workspace check", "--model", "echo", "--workspace", root, "--ephemeral", "--json"];
  const error = await exec(process.execPath, args, { env, cwd: dir }).catch((error: { code: number; stderr: string }) => error);
  expect(error).toMatchObject({ code: 2, stderr: expect.stringContaining(expectedMessage(root)) });
  const command = error.stderr.trim().split("e.g. ").at(-1)!;
  expect(command.startsWith("mkdir -p ")).toBe(true);
  // Use only the test's isolated HOME and PATH; execute exactly the printed repair.
  await exec("/bin/sh", ["-c", command], { env: { ...env, PATH: "/usr/bin:/bin" }, cwd: dir });
  expect((await lstat(root)).isDirectory()).toBe(true);
  const result = await exec(process.execPath, args, { env, cwd: dir });
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "completed", output: "Echo: workspace check" });
}, 20_000);
