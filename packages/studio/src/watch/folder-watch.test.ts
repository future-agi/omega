// What the watcher sees and what it costs, on real folders: folders that are left out take no watch of the system, a build that an
// entry points at is watched, and where the system gives no more watches the saves are found all the same. The limit itself is a
// stand-in (`fs.watch` that throws what Node throws then); the files and the saves are real.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const system = vi.hoisted(() => ({ watchesLeft: Number.POSITIVE_INFINITY }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof fs.watch>) => {
    if (system.watchesLeft <= 0) {
      throw Object.assign(new Error("ENOSPC: System limit for number of file watchers reached"), {
        code: "ENOSPC",
      });
    }
    system.watchesLeft -= 1;
    return fs.watch(...args);
  };
  return { ...fs, watch };
});
const { WATCH_LIMIT_LINE, watchStudioProject } = await import("./watcher.js");

const cleanups: Array<() => void> = [];
afterEach(() => {
  system.watchesLeft = Number.POSITIVE_INFINITY;
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function project(files: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-folder-watch-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (name: string, text = "x") => {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  const seen: string[] = [];
  const said: string[] = [];
  const begin = async () => {
    await wait(100);
    const watcher = watchStudioProject({
      root,
      debounceMs: 50,
      byFolder: true,
      onLimit: (line) => said.push(line),
      onChange: (changed) => {
        seen.push(...changed);
      },
    });
    cleanups.push(() => watcher.close());
    await wait(100);
  };
  /** The files that the watcher tells of after `change`. */
  const after = async (change: () => void, within = 500) => {
    seen.length = 0;
    change();
    await wait(within);
    return [...new Set(seen)].sort();
  };
  return { root, write, begin, after, said };
}
const manifest = (module: string) =>
  JSON.stringify({ entries: [{ id: "a", kind: "workflow", module, export: "workflow" }] });

/** How many watches of the system this process holds. */
const systemWatches = () =>
  readdirSync("/proc/self/fdinfo")
    .map((descriptor) => {
      try {
        return readFileSync(`/proc/self/fdinfo/${descriptor}`, "utf8").split("inotify wd:").length;
      } catch {
        return 1;
      }
    })
    .reduce((sum, parts) => sum + parts - 1, 0);

describe("the watch of each folder", () => {
  it.runIf(process.platform === "linux")(
    "takes one watch for each folder of the project, and none for its files, packages and Python environment",
    async () => {
      const names = Array.from({ length: 40 }, (_, index) => `f${index}`);
      const { begin } = project(
        Object.fromEntries([
          ...names.map((name) => [`src/${name}.ts`, "x"]),
          ...names.map((name) => [`node_modules/${name}/index.js`, "x"]),
          ...names.map((name) => [`.venv/lib/${name}/__init__.py`, "x"]),
          ...names.map((name) => [`dist/${name}/index.js`, "x"]),
        ]),
      );
      const before = systemWatches();
      await begin();
      expect(systemWatches() - before).toBe(2);
    },
  );

  it("follows folders that come, are replaced and go, and the target of a link", async () => {
    const outside = project({ "shared/prompt.md": "one", "one.md": "one" });
    const { root, write, begin, after } = project({ "src/a.ts": "x" });
    symlinkSync(path.join(outside.root, "shared"), path.join(root, "shared"));
    symlinkSync(path.join(outside.root, "one.md"), path.join(root, "one.md"));
    symlinkSync(root, path.join(root, "src", "back"));
    await begin();
    expect(await after(() => write("deep/er/b.ts"))).toContain("deep/er/b.ts");
    expect(await after(() => write("deep/er/b.ts", "y"))).toEqual(["deep/er/b.ts"]);
    write("next/a.ts", "new");
    await wait(300);
    await after(() => {
      renameSync(path.join(root, "src"), path.join(root, "old"));
      renameSync(path.join(root, "next"), path.join(root, "src"));
    });
    expect(await after(() => write("src/a.ts", "newer"))).toEqual(["src/a.ts"]);
    expect(
      await after(() => rmSync(path.join(root, "deep"), { recursive: true, force: true })),
    ).toContain("deep/er/b.ts");
    expect(await after(() => outside.write("shared/prompt.md", "two"))).toEqual([
      "shared/prompt.md",
    ]);
    expect(await after(() => outside.write("one.md", "two"))).toEqual(["one.md"]);
  });
});

describe("a build that an entry points at", () => {
  it("is watched, also when it is built after the start or named later", async () => {
    const { root, write, begin, after } = project({
      "omega.studio.json": manifest("./dist/agent.js"),
      "out/other.js": "x",
    });
    await begin();
    expect(await after(() => write("dist/agent.js", "one"))).toContain("dist/agent.js");
    expect(await after(() => write("dist/labels.js", "two"))).toEqual(["dist/labels.js"]);
    expect(
      await after(() => {
        rmSync(path.join(root, "dist"), { recursive: true });
        write("dist/agent.js", "three");
      }),
    ).toContain("dist/agent.js");
    await wait(300);
    expect(await after(() => write("dist/node_modules/x/index.js"))).toEqual([]);
    expect(await after(() => write("out/other.js", "two"))).toEqual([]);
    await after(() => write("omega.studio.json", manifest("./out/other.js")));
    expect(await after(() => write("out/other.js", "three"))).toEqual(["out/other.js"]);
    expect(await after(() => write("dist/agent.js", "four"))).toEqual([]);
  });

  it("is watched where a graph of langgraph.json lies in it", async () => {
    const { write, begin, after } = project({
      "langgraph.json": JSON.stringify({
        graphs: { a: "./build/graph.js:graph", b: { path: "./src/b.ts:b" } },
      }),
      "build/graph.js": "x",
    });
    await begin();
    expect(await after(() => write("build/graph.js", "two"))).toEqual(["build/graph.js"]);
  });

  it("is not watched where no entry points at it", async () => {
    const { write, begin, after } = project({
      "omega.studio.json": manifest("./src/agent.ts"),
      "dist/agent.js": "x",
    });
    await begin();
    expect(await after(() => write("dist/agent.js", "two"))).toEqual([]);
  });
});

describe("a system that gives no more watches", () => {
  it.each([0, 2])(
    "says so once, and still finds every save (%i watches left)",
    async (left) => {
      const { root, write, begin, after, said } = project({
        "a.ts": "x",
        "src/b.ts": "x",
        "src/deep/c.ts": "x",
        "node_modules/x/index.js": "x",
      });
      system.watchesLeft = left;
      await begin();
      expect(said).toEqual([WATCH_LIMIT_LINE]);
      for (const file of ["a.ts", "src/b.ts", "src/deep/c.ts"])
        expect(await after(() => write(file, "changed"), 1_600), file).toEqual([file]);
      expect(await after(() => write("src/deep/new/d.ts"), 1_600)).toContain("src/deep/new/d.ts");
      expect(
        await after(() => rmSync(path.join(root, "src/deep/c.ts"), { force: true }), 1_600),
      ).toEqual(["src/deep/c.ts"]);
      expect(await after(() => write("node_modules/x/index.js", "changed"), 1_600)).toEqual([]);
      expect(said).toHaveLength(1);
    },
    20_000,
  );
});
