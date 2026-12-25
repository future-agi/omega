// Which folder above a project is the root of its workspace: only one whose own list names this very package, as npm, pnpm,
// yarn and bun write that list. Real folders.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Files that belong to somebody else: a test cannot give a real one away. */
const foreign = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const lstatSync = (file: string) => {
    const stat = fs.lstatSync(file);
    if (foreign.has(file)) stat.uid += 1;
    return stat;
  };
  return { ...fs, lstatSync };
});

const { studioLinkedPackages, studioWorkspaceRoot } = await import("./workspace-root.js");

let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-workspace-list-")));
});
afterEach(() => {
  foreign.clear();
  rmSync(root, { recursive: true, force: true });
});

function packageAt(...parts: readonly string[]): string {
  const dir = path.join(root, ...parts);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: parts.join("-") }));
  return dir;
}
const manifest = (value: unknown): void =>
  writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "shop", private: true, workspaces: value }),
  );
const pnpm = (text: string): void => writeFileSync(path.join(root, "pnpm-workspace.yaml"), text);

describe("the workspace root of a project", () => {
  it("is the folder whose package.json names the package, with a list or an object", () => {
    const agent = packageAt("packages", "agent");
    for (const list of [
      ["packages/*"],
      { packages: ["packages/*"] },
      ["./packages/agent/"],
      ["apps/*", "packages/ag{ent,ency}"],
      ["**"],
      ["packages/**"],
      ["packages/a?ent"],
    ]) {
      manifest(list);
      expect(studioWorkspaceRoot(agent), JSON.stringify(list)).toBe(root);
    }
  });

  it("is the folder whose pnpm-workspace.yaml names the package", () => {
    const agent = packageAt("packages", "agent");
    for (const text of [
      'packages:\n  - "packages/*"\n',
      "packages:\n- packages/*\n",
      "# ours\ncatalog:\n  ms: 2.1.3\npackages:\n  # apps\n  - 'apps/*'\n\n  - packages/* # agents\nonlyBuiltDependencies:\n  - esbuild\n",
      'packages: ["apps/*", "packages/*"]\r\n',
    ]) {
      pnpm(text);
      expect(studioWorkspaceRoot(agent), text).toBe(root);
    }
  });

  it("is nothing when the list does not name the package", () => {
    const agent = packageAt("packages", "agent");
    const deep = packageAt("packages", "agent", "examples", "one");
    const hidden = packageAt("packages", ".hidden");
    const installed = packageAt("packages", "node_modules", "agent");
    for (const list of [
      ["apps/*"],
      [],
      ["packages/agen"],
      ["packages"],
      ["agent"],
      ["packages/*", "!packages/agent"],
      ["!packages/x"],
      "packages/*",
      { packages: "packages/*" },
      [7],
      ["packages/[a]gent"],
    ]) {
      manifest(list);
      expect(studioWorkspaceRoot(agent), JSON.stringify(list)).toBeUndefined();
    }
    manifest(["packages/*"]);
    for (const dir of [deep, hidden]) expect(studioWorkspaceRoot(dir), dir).toBeUndefined();
    manifest(["packages/**"]);
    expect(studioWorkspaceRoot(installed)).toBeUndefined();
    expect(studioWorkspaceRoot(deep)).toBe(root);
  });

  it("is nothing for a pnpm-workspace.yaml that lists no packages, or in a way that is not read", () => {
    const agent = packageAt("packages", "agent");
    for (const text of [
      "onlyBuiltDependencies:\n  - packages/*\n",
      "packages:\n",
      "packages: &all\n  <<: x\n",
      "other:\n  packages:\n    - packages/*\n",
      'packages:\n  - "packages/*"\n  - "!packages/agent"\n',
    ]) {
      pnpm(text);
      expect(studioWorkspaceRoot(agent), text).toBeUndefined();
    }
  });

  it("is nothing for a folder that is no package, for a list that cannot be read, and for the root itself", () => {
    manifest(["packages/*"]);
    mkdirSync(path.join(root, "packages", "plain"), { recursive: true });
    expect(studioWorkspaceRoot(path.join(root, "packages", "plain"))).toBeUndefined();
    expect(studioWorkspaceRoot(root)).toBeUndefined();
    const agent = packageAt("packages", "agent");
    writeFileSync(path.join(root, "package.json"), '{"workspaces": ["packages/*"');
    expect(studioWorkspaceRoot(agent)).toBeUndefined();
    rmSync(path.join(root, "package.json"));
    mkdirSync(path.join(root, "package.json"));
    expect(studioWorkspaceRoot(agent)).toBeUndefined();
  });

  it("goes past a folder whose list does not name the package to one above it that does", () => {
    const agent = packageAt("team", "agents", "one");
    writeFileSync(
      path.join(root, "team", "package.json"),
      JSON.stringify({ workspaces: ["apps/*"] }),
    );
    manifest(["team/agents/*"]);
    expect(studioWorkspaceRoot(agent)).toBe(root);
  });
});

describe("a list above the project that somebody else put there", () => {
  it("is not taken, and a workspace whose node_modules is somebody else's is none", () => {
    const agent = packageAt("packages", "agent");
    manifest(["packages/*"]);
    mkdirSync(path.join(root, "node_modules"));
    expect(studioWorkspaceRoot(agent)).toBe(root);
    foreign.add(path.join(root, "package.json"));
    expect(studioWorkspaceRoot(agent)).toBeUndefined();
    foreign.clear();
    foreign.add(path.join(root, "node_modules"));
    expect(studioWorkspaceRoot(agent)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "is not taken through a link to a list of the project's owner",
    () => {
      const agent = packageAt("shared", "agent");
      const own = path.join(packageAt("elsewhere"), "package.json");
      writeFileSync(own, JSON.stringify({ workspaces: ["*"] }));
      symlinkSync(own, path.join(root, "shared", "package.json"));
      expect(studioWorkspaceRoot(agent)).toBeUndefined();
      rmSync(path.join(root, "shared", "package.json"));
      writeFileSync(
        path.join(root, "shared", "package.json"),
        JSON.stringify({ workspaces: ["*"] }),
      );
      expect(studioWorkspaceRoot(agent)).toBe(path.join(root, "shared"));
    },
  );
});

describe("a pattern of the list", () => {
  it("takes no time, however it is written", () => {
    const long = "a".repeat(200);
    const agent = packageAt("packages", ...Array.from({ length: 20 }, () => "a"), long);
    manifest([
      `**/${"*a".repeat(300)}b`,
      `${"**/a/".repeat(200)}b`,
      `**/${"{a,aa}".repeat(300)}b`,
      `**/${"*{,a}".repeat(300)}b`,
      `**/${"?".repeat(5_000)}`,
    ]);
    const started = performance.now();
    expect(studioWorkspaceRoot(agent)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(5_000);
    manifest([`**/${"*a".repeat(100)}`]);
    expect(studioWorkspaceRoot(agent)).toBe(root);
  });

  it("matches a name with stars, question marks and choices, and goes through no hidden folder", () => {
    const agent = packageAt("packages", "my-agent.v2");
    const hidden = packageAt("packages", ".cache", "agent");
    for (const pattern of [
      "packages/my-*",
      "packages/*.v2",
      "packages/m*a*t.v?",
      "packages/{her,my}-{agent,tool}.v2",
      "{apps,packages}/{my*,x}",
      "**/*agent*",
    ]) {
      manifest([pattern]);
      expect(studioWorkspaceRoot(agent), pattern).toBe(root);
    }
    for (const pattern of [
      "packages/my?",
      "packages/{her,his}-*",
      "packages/myXagentXv2",
      "packages/my-agent.v2/**/x",
    ]) {
      manifest([pattern]);
      expect(studioWorkspaceRoot(agent), pattern).toBeUndefined();
    }
    manifest(["**"]);
    expect(studioWorkspaceRoot(hidden)).toBeUndefined();
    manifest(["packages/.cache/*"]);
    expect(studioWorkspaceRoot(hidden)).toBe(root);
  });
});

describe("the workspace's packages that omega dev watches with the project", () => {
  /** Every package linked into the root, as npm does it, each with the names it depends on. */
  function workspace(packages: Readonly<Record<string, readonly string[]>>): void {
    manifest(["**"]);
    mkdirSync(path.join(root, "node_modules"));
    for (const [folder, uses] of Object.entries(packages)) {
      const dir = path.join(root, folder);
      const name = path.basename(folder);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name, dependencies: Object.fromEntries(uses.map((use) => [use, "*"])) }),
      );
      symlinkSync(dir, path.join(root, "node_modules", name), "junction");
    }
  }
  const at = (...folders: readonly string[]): string[] =>
    folders.map((folder) => path.join(root, folder));

  it("are the ones it names, and the ones they name, not every package that is linked", () => {
    workspace({ agent: ["tools", "zod"], tools: ["words"], words: ["tools"], site: ["tools"] });
    expect([...studioLinkedPackages(path.join(root, "agent"))].sort()).toEqual(
      at("tools", "words"),
    );
    expect(studioLinkedPackages(path.join(root, "words"))).toEqual(at("tools"));
  });

  it("are never the project itself, a package around it or one inside it: its own watch sees those files", () => {
    workspace({
      "apps/web": ["agent"],
      "apps/web/agent": ["web", "inner", "agent"],
      "apps/web/agent/inner": [],
    });
    expect(studioLinkedPackages(path.join(root, "apps", "web", "agent"))).toEqual([]);
  });

  it("are none without a workspace, and none with a package.json that cannot be read", () => {
    workspace({ agent: ["tools"], tools: [] });
    writeFileSync(path.join(root, "agent", "package.json"), "{");
    expect(studioLinkedPackages(path.join(root, "agent"))).toEqual([]);
    manifest(["tools"]);
    expect(studioLinkedPackages(path.join(root, "agent"))).toEqual([]);
  });
});
