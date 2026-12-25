// What an init project tells pnpm about build scripts: no file inside somebody's pnpm workspace, the same answer in
// every project that has its own file. That pnpm 8 to 12 accept these lines is checked by hand with the real programs.
import { afterEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initCommand } from "./init-command.js";
import {
  INIT_PNPM_BUILD_LINES,
  initPnpmBuildFiles,
  initPnpmWorkspaceNote,
  pnpmWorkspaceFileOf,
} from "./init-pnpm-builds.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-init-builds-")));
  roots.push(root);
  return root;
}

/** Somebody's workspace with `settings` in its file, and the folder a project goes to. */
function workspace(settings = ""): { readonly file: string; readonly target: string } {
  const root = scratch();
  const file = path.join(root, "pnpm-workspace.yaml");
  writeFileSync(file, `packages:\n  - "apps/*"\n${settings}`);
  const target = path.join(root, "apps", "agent");
  mkdirSync(path.dirname(target), { recursive: true });
  return { file, target };
}

async function init(target: string, ...args: string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const io = {
    stdout: { write: (value: string) => ((text += value), true) },
    stderr: { write: () => true },
  };
  const before = process.env["OMEGA_INIT_CORE_DEPENDENCY"];
  process.env["OMEGA_INIT_CORE_DEPENDENCY"] = "1.0.0"; // a published version, as an installed CLI pins it
  try {
    return { code: await initCommand([target, "--sandbox", "none", ...args], io), text };
  } finally {
    if (before === undefined) delete process.env["OMEGA_INIT_CORE_DEPENDENCY"];
    else process.env["OMEGA_INIT_CORE_DEPENDENCY"] = before;
  }
}

describe("the build scripts of an init project", () => {
  it("says no to esbuild's build script, in the words of pnpm 10 and of pnpm 11 and later", async () => {
    const target = path.join(scratch(), "agent");
    expect((await init(target)).code).toBe(0);
    const text = readFileSync(path.join(target, "pnpm-workspace.yaml"), "utf8");
    expect(text).toContain("\nallowBuilds:\n  esbuild: false\n");
    expect(text).toContain("\nignoredBuiltDependencies:\n  - esbuild\n");
    expect(text).toContain('\npackages:\n  - "."\n'); // pnpm 10.4 and earlier end every command without it
    expect(text).not.toMatch(/true|onlyBuiltDependencies/u); // nothing is allowed
  });

  it("writes no file inside somebody's pnpm workspace, and says what that workspace needs", async () => {
    const { file, target } = workspace();
    const { code, text } = await init(target);
    expect(code).toBe(0);
    expect(existsSync(path.join(target, "pnpm-workspace.yaml"))).toBe(false);
    expect(text).toContain(
      `pnpm workspace: ${file} counts for this folder. With pnpm 11 or later, add there: allowBuilds: { esbuild: false }\n`,
    );
  });

  it("does not touch a pnpm-workspace.yaml that is already in the folder", async () => {
    const target = scratch();
    const own = "packages:\n  - lib\n";
    writeFileSync(path.join(target, "pnpm-workspace.yaml"), own);
    const { code, text } = await init(target);
    expect(code).toBe(0);
    expect(readFileSync(path.join(target, "pnpm-workspace.yaml"), "utf8")).toBe(own);
    expect(text).toContain("add there: allowBuilds: { esbuild: false }");
  });

  it("is quiet where the workspace has an answer, and in a plain folder", () => {
    const answered = workspace("allowBuilds:\n  esbuild: true\n");
    expect(initPnpmBuildFiles(answered.target)).toEqual([]);
    expect(initPnpmWorkspaceNote(answered.target)).toBeUndefined();
    const plain = path.join(scratch(), "agent");
    expect(pnpmWorkspaceFileOf(plain)).toBeUndefined();
    expect(initPnpmWorkspaceNote(plain)).toBeUndefined();
    expect(initPnpmBuildFiles(plain)[0]?.content).toContain(INIT_PNPM_BUILD_LINES.join("\n"));
  });
});
