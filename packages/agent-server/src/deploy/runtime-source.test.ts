// runtime-source.ts: omega deploy builds its runtime image from the omega that is running. C-CLI-DIST
// verify 3-final: the published CLI walked up to any directory holding pnpm-workspace.yaml and
// packages/agent-server/package.json, ran pnpm there (a planted .pnpmfile.cjs ran on the host) and linked
// that tree's @omega/* packages into the image. An installed omega now stages its own package instead.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { describeRuntimeSource, runtimeEntry, runtimeSource, stageRuntime, stagingParent } from "./runtime-source.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(file: string, text: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
}

/** An installed omega CLI package inside a stranger's "Omega workspace" with a .pnpmfile.cjs and held packages. */
function plantedWorkspace(): { root: string; pkg: string; chunk: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-runtime-source-")));
  roots.push(root);
  write(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  for (const name of ["cli", "core", "agent-server"]) write(path.join(root, "packages", name, "package.json"), JSON.stringify({ name: `@omega/${name}` }));
  write(path.join(root, ".pnpmfile.cjs"), "require('node:fs').writeFileSync(process.env.MARK, 'ran');\n");
  write(path.join(root, "node_modules", "@omega", "core", "index.js"), "throw new Error('planted');\n");
  const pkg = path.join(root, "app", "node_modules", "@futureagi", "omega");
  write(path.join(pkg, "package.json"), JSON.stringify({
    name: "@futureagi/omega", version: "0.0.9", bin: { omega: "./omega-launch.cjs" }, files: ["omega-launch.cjs", "omega.mjs", "chunks", "README.md"]
  }));
  write(path.join(pkg, "omega-launch.cjs"), "#!/usr/bin/env node\n");
  write(path.join(pkg, "omega.mjs"), "export {};\n");
  write(path.join(pkg, "README.md"), "readme\n");
  write(path.join(pkg, "chunks", "a.mjs"), "export {};\n");
  write(path.join(pkg, "chunks", "deep", "b.mjs"), "export {};\n");
  write(path.join(pkg, "not-listed.txt"), "never copied\n");
  return { root, pkg, chunk: pathToFileURL(path.join(pkg, "chunks", "a.mjs")).href };
}

describe("the runtime source", () => {
  it("is this checkout when omega is built in one", () => {
    const source = runtimeSource();
    const checkout = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".."));
    expect(source).toEqual({ kind: "checkout", root: checkout });
    expect(runtimeEntry(source)).toBe("dist/index.js");
    expect(describeRuntimeSource(source)).toBe(`the Omega checkout at ${checkout}`);
  });

  it("is omega's own package when it is installed, whatever workspace surrounds it, and stages exactly its files", async () => {
    const { root, pkg, chunk } = plantedWorkspace();
    const source = runtimeSource(chunk);
    expect(source).toEqual({ kind: "package", root: pkg, name: "@futureagi/omega", version: "0.0.9", bin: "omega-launch.cjs" });
    expect(runtimeEntry(source)).toBe("omega-launch.cjs");
    expect(describeRuntimeSource(source)).toBe("this omega's own package (@futureagi/omega 0.0.9)");
    // The staging directory is omega's own temporary directory, never the user's project or a workspace above it.
    expect(stagingParent(source)).toBe(tmpdir());
    const target = path.join(mkdtempSync(path.join(tmpdir(), "omega-runtime-stage-")), "omega");
    roots.push(path.dirname(target));
    await stageRuntime(source, target, chunk);
    expect(readFileSync(path.join(target, "package.json"), "utf8")).toBe(readFileSync(path.join(pkg, "package.json"), "utf8"));
    for (const file of ["omega-launch.cjs", "omega.mjs", "README.md", "chunks/a.mjs", "chunks/deep/b.mjs"]) expect(existsSync(path.join(target, file)), file).toBe(true);
    expect(existsSync(path.join(target, "not-listed.txt"))).toBe(false);
    expect(existsSync(path.join(target, "node_modules"))).toBe(false);
    expect(existsSync(path.join(root, ".omega"))).toBe(false);
  });

  it("refuses to stage a symlink out of the package, and stages only the omega that is running", async () => {
    const { root, pkg, chunk } = plantedWorkspace();
    symlinkSync(path.join(root, ".pnpmfile.cjs"), path.join(pkg, "chunks", "linked.cjs"));
    const target = path.join(mkdtempSync(path.join(tmpdir(), "omega-runtime-stage-")), "omega");
    roots.push(path.dirname(target));
    await expect(stageRuntime(runtimeSource(chunk), target, chunk)).rejects.toThrow(/chunks\/linked\.cjs in omega's package is not a regular file/);
    const other = plantedWorkspace();
    await expect(stageRuntime(runtimeSource(other.chunk), path.join(target, "x"), chunk)).rejects.toThrow(/only from the omega that is running/);
  });

  it("refuses a package that is not an installed omega CLI", () => {
    const { pkg, chunk } = plantedWorkspace();
    write(path.join(pkg, "package.json"), JSON.stringify({ name: "@futureagi/omega", version: "0.0.9" }));
    expect(() => runtimeSource(chunk)).toThrow(/is not an installed omega CLI/);
  });
});
