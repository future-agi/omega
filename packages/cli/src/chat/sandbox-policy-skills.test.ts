import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chatSandboxPolicy, chatSkillFolders } from "./sandbox-policy.js";

let top: string;
let root: string;

beforeEach(async () => {
  top = await mkdtemp(path.join(os.tmpdir(), "omega-skill-folders-"));
  root = path.join(top, "work");
  await mkdir(root);
  vi.stubEnv("HOME", path.join(top, "home"));
  vi.stubEnv("USERPROFILE", path.join(top, "home"));
  vi.stubEnv("OMEGA_HOME", path.join(top, "other"));
  vi.stubEnv("OMEGA_SHELL_KERNEL_READABLE", ".ssh");
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(top, { recursive: true, force: true });
});

it("a confined command sees the folders of skills that are there, beside what the operator names", async () => {
  const [ordinary, other] = [path.join(top, "home/.omega/skills"), path.join(top, "other/skills")];
  expect(chatSkillFolders(root)).toEqual(expect.arrayContaining([ordinary, other]));
  expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([".ssh"]);
  await mkdir(ordinary, { recursive: true });
  expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([".ssh", ordinary]);
  await mkdir(other, { recursive: true });
  expect(chatSandboxPolicy(root).kernelReadableProtectedPaths).toEqual([".ssh", ordinary, other]);
});
