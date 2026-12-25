import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { deriveSandboxKernelRules } from "./sandbox-kernel-rules.js";
import {
  createSocietyWorkDirectoryCopy,
  removeSocietyWorkDirectoryCopy,
  resolveSocietyMemberWorkDirectoryOptions,
  snapshotSocietyWorkDirectory,
} from "./society-work-directory.js";
import { LocalSandbox } from "./sandbox.js";

/** A repository that says it is a partial clone, lacks one folder's object, and names the program to fetch it with. */
let base: string;
let root: string;
const git = (...args: string[]): string =>
  execFileSync(
    "git",
    ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  ).trim();

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-missing-object-")));
  root = path.join(base, "work");
  for (const folder of ["in", "out"]) mkdirSync(path.join(root, folder), { recursive: true });
  writeFileSync(path.join(root, "in", "a.txt"), "a\n");
  writeFileSync(path.join(root, "out", "b.txt"), "b\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "start");
  git("sparse-checkout", "init", "--cone", "--sparse-index");
  git("sparse-checkout", "set", "in");
  const program = path.join(base, "program");
  writeFileSync(program, `#!/bin/sh\necho x >> '${base}/started'\nexit 1\n`);
  chmodSync(program, 0o755);
  const missing = git("rev-parse", "HEAD:out");
  git("config", "core.repositoryformatversion", "1");
  git("config", "extensions.partialClone", "origin");
  git("config", "remote.origin.url", base);
  git("config", "remote.origin.promisor", "true");
  git("config", "remote.origin.uploadpack", program);
  rmSync(path.join(root, ".git", "objects", missing.slice(0, 2), missing.slice(2)));
});

afterEach(() => rmSync(base, { recursive: true, force: true, maxRetries: 3 }));

const started = (): boolean => existsSync(path.join(base, "started"));

it.skipIf(process.platform === "win32")(
  "a member's copy starts no program of the project for a missing object",
  async () => {
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
    await createSocietyWorkDirectoryCopy(
      await snapshotSocietyWorkDirectory(root, options),
      options,
    ).then(removeSocietyWorkDirectoryCopy, () => undefined);
    expect(started()).toBe(false);
  },
);

it.skipIf(process.platform === "win32").each(["include", "includeIf.gitdir:**/worktrees/**"])(
  "nor a hook named in the settings (%s)",
  async (include) => {
    root = path.join(base, "whole");
    mkdirSync(root);
    writeFileSync(path.join(root, "a.txt"), "a\n");
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "start");
    const settings = path.join(root, ".git", "more");
    git("config", `${include}.path`, "more");
    git("config", "--file", settings, "hook.planted.command", path.join(base, "program"));
    for (const event of ["post-index-change", "reference-transaction", "post-checkout"])
      git("config", "--file", settings, "--add", "hook.planted.event", event);
    const options = resolveSocietyMemberWorkDirectoryOptions({ parentDirectory: base });
    const snapshot = await snapshotSocietyWorkDirectory(root, options);
    const copy = await createSocietyWorkDirectoryCopy(snapshot, options);
    expect(copy.worktree).toBeDefined();
    await removeSocietyWorkDirectoryCopy(copy);
    expect(started()).toBe(false);
  },
);

it.skipIf(process.platform === "win32")("the sandbox's own questions start none either", () => {
  deriveSandboxKernelRules({ root, protectedPaths: ["out"], defaultSecretPaths: [] });
  // Making one lists the ignored paths.
  void new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    antiLeak: { protectIgnoredPaths: true },
  });
  expect(started()).toBe(false);
});
