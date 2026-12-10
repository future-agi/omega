import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";

const dirs: string[] = [];
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-workspace-init-")));
  dirs.push(root);
  return root;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

function expectedMessage(root: string): string {
  return `workspaceRoot must be an existing directory, not a symlink: ${JSON.stringify(root)}. `
    + `If a file or symlink blocks the path, choose another path; create the directory first, e.g. mkdir -p '${root.replace(/'/g, "'\\''")}'`;
}
async function refused(root: string): Promise<NodeJS.ErrnoException> {
  const provider = scriptedModel({ turns: ["not called"] });
  const result = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral" }).then(
    async (handle) => { await handle.close(); return undefined; },
    (error: unknown) => error
  );
  expect(provider.calls).toBe(0);
  expect(result).toBeInstanceOf(Error);
  return result as NodeJS.ErrnoException;
}

it.each(["missing", "owner's workspace $(echo nope); `echo nope`/nested"])("SDK gives a repair for missing workspace %s and preserves the native error fields", async (name) => {
  const root = path.join(await fixture(), name);
  const native = await lstat(root).catch((error: NodeJS.ErrnoException) => error) as NodeJS.ErrnoException;
  const error = await refused(root);
  expect(Object.getPrototypeOf(error)).toBe(Object.getPrototypeOf(native));
  expect(error).toMatchObject({ name: native.name, code: "ENOENT", errno: native.errno, syscall: "lstat", path: root });
  expect(error.message).toBe(expectedMessage(root));
  await expect(lstat(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("SDK names a regular-file workspace and keeps a plain Error without a code", async () => {
  const root = path.join(await fixture(), "workspace.txt");
  await writeFile(root, "leave this file intact");
  const error = await refused(root);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).not.toHaveProperty("code");
  expect(error.message).toBe(expectedMessage(root));
  expect(await readFile(root, "utf8")).toBe("leave this file intact");
});

it("SDK gives a repair for a non-directory ancestor without changing ENOTDIR", async () => {
  const parent = path.join(await fixture(), "file");
  await writeFile(parent, "leave this file intact");
  const root = path.join(parent, "workspace");
  const native = await lstat(root).catch((error: NodeJS.ErrnoException) => error) as NodeJS.ErrnoException;
  const error = await refused(root);
  expect(Object.getPrototypeOf(error)).toBe(Object.getPrototypeOf(native));
  expect(error).toMatchObject({ name: native.name, code: "ENOTDIR", errno: native.errno, syscall: "lstat", path: root });
  expect(error.message).toBe(expectedMessage(root));
  expect(await readFile(parent, "utf8")).toBe("leave this file intact");
});

it.each([false, true])("SDK still rejects a workspace symlink with no code (dangling=%s)", async (dangling) => {
  const dir = await fixture(), target = path.join(dir, "target"), root = path.join(dir, "workspace");
  if (!dangling) await mkdir(target);
  await symlink(target, root);
  const error = await refused(root);
  expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
  expect(error).not.toHaveProperty("code");
  expect(error.message).toBe(expectedMessage(root));
  expect((await lstat(root)).isSymbolicLink()).toBe(true);
});

it("SDK keeps the existing relative-workspace validation", async () => {
  const error = await refused("relative/workspace");
  expect(error.message).toBe("workspaceRoot must be an explicit absolute directory");
  expect(error).not.toHaveProperty("code");
});

it("SDK does not replace unrelated filesystem validation errors", async () => {
  const root = path.join(await fixture(), "invalid\0workspace");
  const native = await lstat(root).catch((error: NodeJS.ErrnoException) => error) as NodeJS.ErrnoException;
  const error = await refused(root);
  expect(Object.getPrototypeOf(error)).toBe(Object.getPrototypeOf(native));
  expect(error).toMatchObject({ name: native.name, code: "ERR_INVALID_ARG_VALUE", message: native.message });
  expect(error.message).not.toContain("mkdir -p");
});

it("SDK still opens an existing directory without a model call", async () => {
  const root = await fixture(), provider = scriptedModel({ turns: ["not called"] });
  const handle = await createOmegaAgent({ provider, workspaceRoot: root, persistence: "ephemeral" });
  try { expect(provider.calls).toBe(0); }
  finally { await handle.close(); }
});
