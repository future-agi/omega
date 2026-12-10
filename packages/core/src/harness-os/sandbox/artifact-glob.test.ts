/**
 * `collectArtifacts` patterns mean the same thing on every provider. The local provider and the
 * container provider's host side walk a real directory; the hosted provider's glob is covered in its
 * own package with the same table.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createArtifactFs } from "../../harness-os-artifact-fs.js";
import { createLocalSandboxProvider } from "../../harness-os-sandbox.js";
import { collectWorkspaceArtifacts } from "../sandbox-docker/workspace-fs.js";

let base: string;
let outside: string;
let artifactRoot: string;
beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "omega-glob-base-"));
  outside = await mkdtemp(path.join(tmpdir(), "omega-glob-out-"));
  artifactRoot = await mkdtemp(path.join(tmpdir(), "omega-glob-art-"));
});
afterEach(async () => {
  for (const dir of [base, outside, artifactRoot]) await rm(dir, { recursive: true, force: true });
});

const FILES: Record<string, string> = {
  "top.md": "t",
  "top.txt": "t",
  "docs/a.md": "a",
  "docs/deep/b.md": "b",
  "docs/deep/c.txt": "c",
  "q1.log": "q",
  "logs/q2.log": "q"
};

/** Pattern -> the relative paths it must collect. */
const TABLE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["*.md", ["top.md"]],
  ["**/*.md", ["docs/a.md", "docs/deep/b.md", "top.md"]],
  ["docs/**", ["docs/a.md", "docs/deep/b.md", "docs/deep/c.txt"]],
  ["docs/**/*.md", ["docs/a.md", "docs/deep/b.md"]],
  ["docs/*.md", ["docs/a.md"]],
  ["q?.log", ["q1.log"]],
  ["**/q?.log", ["logs/q2.log", "q1.log"]],
  ["top.txt", ["top.txt"]]
];

async function seed(root: string): Promise<void> {
  for (const [relative, content] of Object.entries(FILES)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
}

const labels = (refs: readonly { metadata?: unknown }[]): string[] =>
  refs.map((ref) => String((ref.metadata as { relativePath?: string } | undefined)?.relativePath ?? "")).sort();

describe("container provider host-side collectWorkspaceArtifacts", () => {
  it.each(TABLE)("pattern %s collects %j", async (pattern, expected) => {
    const root = path.join(base, "ws");
    await mkdir(root);
    await seed(root);
    const refs = await collectWorkspaceArtifacts({ id: "ws", rootDir: root, providerId: "container", createdAt: new Date().toISOString() }, [pattern], createArtifactFs({ root: artifactRoot }));
    expect(labels(refs)).toEqual([...expected]);
  });

  it("never collects a symlink that leaves the workspace, collects each file once, and honours maxFiles", async () => {
    const root = path.join(base, "ws");
    await mkdir(root);
    await seed(root);
    await writeFile(path.join(outside, "secret.md"), "SECRET");
    await symlink(path.join(outside, "secret.md"), path.join(root, "link.md"));
    await symlink(outside, path.join(root, "outdir"));
    const workspace = { id: "ws", rootDir: root, providerId: "container", createdAt: new Date().toISOString() };
    const artifacts = createArtifactFs({ root: artifactRoot });
    const refs = await collectWorkspaceArtifacts(workspace, ["**/*.md", "top.md", "link.md", "../*.md", "  "], artifacts);
    expect(labels(refs)).toEqual(["docs/a.md", "docs/deep/b.md", "top.md"]);
    expect(await collectWorkspaceArtifacts(workspace, ["**/*"], artifacts, { maxFiles: 2 })).toHaveLength(2);
  });
});

describe("local provider collectArtifacts", () => {
  it.each(TABLE)("pattern %s collects %j", async (pattern, expected) => {
    const provider = createLocalSandboxProvider({ baseDir: base });
    const workspace = await provider.createWorkspace({ files: FILES });
    try {
      const refs = await provider.collectArtifacts(workspace, [pattern], createArtifactFs({ root: artifactRoot }));
      expect(labels(refs)).toEqual([...expected]);
    } finally {
      await provider.destroyWorkspace(workspace);
    }
  });
});
