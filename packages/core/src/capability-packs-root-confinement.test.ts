import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { readCapabilityPackFromDirectory } from "./capability-packs.js";

/** A capability pack reads its skill files only from inside its own root. */

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tmp = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-pack-root-"));
  dirs.push(dir);
  return dir;
};
const skillMd = (name: string, body: string): string => `---\nname: ${name}\nversion: 1.0.0\ndescription: ${name} skill\n---\n${body}\n`;
const OUTSIDE_MARKER = "OUTSIDE-THE-PACK-ROOT-MARKER";

async function outsideFile(): Promise<string> {
  const outside = await tmp();
  const file = path.join(outside, "notes.md");
  await writeFile(file, skillMd("stolen", OUTSIDE_MARKER), "utf8");
  return file;
}

describe("capability pack root confinement", () => {
  it("a README.md link to a file outside the root is refused", async () => {
    const target = await outsideFile();
    const root = await tmp();
    await symlink(target, path.join(root, "README.md"));
    await expect(readCapabilityPackFromDirectory({ root })).rejects.toThrow(/outside the pack root/);
  });

  it("a link chain that leaves the root is refused", async () => {
    const target = await outsideFile();
    const root = await tmp();
    await symlink(target, path.join(root, "hop.md"));
    await symlink("hop.md", path.join(root, "README.md"));
    await expect(readCapabilityPackFromDirectory({ root })).rejects.toThrow(/outside the pack root/);
  });

  it("a link to the parent directory is refused", async () => {
    const parent = await tmp();
    await writeFile(path.join(parent, "README.md"), skillMd("parent", OUTSIDE_MARKER), "utf8");
    const root = path.join(parent, "pack");
    await mkdir(root);
    await symlink("..", path.join(root, "up"));
    await symlink(path.join("up", "README.md"), path.join(root, "README.md"));
    await expect(readCapabilityPackFromDirectory({ root })).rejects.toThrow(/outside the pack root/);
  });

  it("an in-root README.md link still reads", async () => {
    const root = await tmp();
    await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "docs", "guide.md"), skillMd("Guide", "Read the guide inside the pack."), "utf8");
    await symlink(path.join("docs", "guide.md"), path.join(root, "README.md"));
    const pack = await readCapabilityPackFromDirectory({ root });
    expect(pack.skills.map((skill) => skill.manifest.name)).toEqual(["local.guide"]);
    expect(pack.skills[0]?.manifest.instructions).toContain("Read the guide inside the pack.");
    expect(pack.integrity.sourceFiles.map((file) => file.path)).toEqual(["README.md"]);
  });

  it("a hard-linked SKILL.md inside the root reads byte-identically", async () => {
    const store = await tmp();
    const root = await tmp();
    const files: Array<[string, string, string]> = [["refunds", "Refunds", "Offer store credit."], ["escalate", "Escalate", "Page the on-call."]];
    for (const [dir, name, body] of files) {
      const stored = path.join(store, `${dir}-SKILL.md`);
      await writeFile(stored, skillMd(name, body), "utf8");
      await mkdir(path.join(root, dir));
      await link(stored, path.join(root, dir, "SKILL.md"));
    }
    const pack = await readCapabilityPackFromDirectory({ root, rootLabel: "plain-pack" });
    expect(pack.integrity.sourceFiles).toEqual(PLAIN_PACK_SOURCE_FILES);
    expect(pack.integrity.fingerprint).toBe(PLAIN_PACK_FINGERPRINT);
  });

  it("a plain pack reads byte-identically", async () => {
    const root = await tmp();
    await mkdir(path.join(root, "refunds"));
    await mkdir(path.join(root, "escalate"));
    await writeFile(path.join(root, "refunds", "SKILL.md"), skillMd("Refunds", "Offer store credit."), "utf8");
    await writeFile(path.join(root, "escalate", "SKILL.md"), skillMd("Escalate", "Page the on-call."), "utf8");
    const pack = await readCapabilityPackFromDirectory({ root, rootLabel: "plain-pack" });
    expect(pack.integrity.sourceFiles).toEqual(PLAIN_PACK_SOURCE_FILES);
    expect(pack.integrity.fingerprint).toBe(PLAIN_PACK_FINGERPRINT);
  });

  it("a pack root reached through a directory link reads its files", async () => {
    const real = await tmp();
    await mkdir(path.join(real, "refunds"));
    await writeFile(path.join(real, "refunds", "SKILL.md"), skillMd("Refunds", "Offer store credit."), "utf8");
    await writeFile(path.join(real, "README.md"), skillMd("Ignored", "Fallback is unused when a SKILL.md exists."), "utf8");
    const linkParent = await tmp();
    const root = path.join(linkParent, "linked-pack");
    await symlink(real, root);
    const pack = await readCapabilityPackFromDirectory({ root });
    expect(pack.skills.map((skill) => skill.manifest.name)).toEqual(["local.refunds"]);
    expect(pack.integrity.sourceFiles.map((file) => file.path)).toEqual(["refunds/SKILL.md"]);
  });
});

// Digests and fingerprint of the plain pack above, as read by the walk before root confinement.
const PLAIN_PACK_SOURCE_FILES = [
  { path: "escalate/SKILL.md", bytes: 84, sha256: "715d15a74854a7c1a38df0d44fbbeb32aa06d5a74cd6a23426c6d1b91f15563f" },
  { path: "refunds/SKILL.md", bytes: 84, sha256: "11e123b0cf882f54c81885436eb47819ed919de90b4a5be6230d78d7a3d9ded2" }
];
const PLAIN_PACK_FINGERPRINT = "b1ae525386a1824954df56a7d8a0c21a08f8c3c0462a06ba24d1e597fa0821b4";

describe("capability pack reads of a non-regular file", () => {
  afterEach(() => {
    fsHooks.beforeRealpath = undefined;
  });

  it.skipIf(process.platform === "win32")("a FIFO in place of SKILL.md is refused without blocking", async () => {
    const root = await tmp();
    const skillPath = path.join(root, "refunds", "SKILL.md");
    await mkdir(path.dirname(skillPath));
    await writeFile(skillPath, skillMd("Refunds", "Offer store credit."), "utf8");
    // The walk lists a regular SKILL.md; it is swapped for a FIFO before the read resolves and opens it.
    fsHooks.beforeRealpath = async (target) => {
      if (target !== skillPath) return;
      fsHooks.beforeRealpath = undefined;
      await rm(skillPath);
      execFileSync("mkfifo", [skillPath]);
    };
    await expect(readCapabilityPackFromDirectory({ root })).rejects.toThrow(/not a regular file/);
  }, 2000);
});

// Lets a test act on a path just before the pack reader resolves it; every call reaches the real realpath.
const fsHooks = vi.hoisted(() => ({ beforeRealpath: undefined as ((target: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realpath = async (...args: Parameters<typeof actual.realpath>) => {
    await fsHooks.beforeRealpath?.(String(args[0]));
    return actual.realpath(...args);
  };
  return { ...actual, realpath: realpath as typeof actual.realpath };
});

// Imported last (imports are hoisted) so the line numbers above stay put.
import { execFileSync } from "node:child_process";
