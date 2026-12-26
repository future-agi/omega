import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { activeMentionToken, searchedPath } from "./input-completion.js";
import {
  chatProjectFiles,
  createProjectFiles,
  matchPaths,
  type ProjectFilesSource,
} from "./project-files.js";

const SHOP = [
  "README.md",
  "package.json",
  "src/cart.js",
  "src/prices.js",
  "src/shopping-cart/index.ts",
  "src/tui/live-controller.ts",
  "src/tui/ShoppingCart.tsx",
  "src/descartes.ts",
  "test/cart.test.js",
  "docs/carts/how.md",
  "डेटा/मूल्य.csv",
];
const files = (paths: readonly string[]) =>
  paths.map((one) => ({ path: one, kind: "file" as const }));
const found = (query: string, most = 60): string[] =>
  matchPaths(files(SHOP), query, most).map((one) => one.path);

/** A project in memory: folders are made of the paths. */
function source(
  paths: readonly string[],
  more: Partial<ProjectFilesSource> = {},
): ProjectFilesSource & { readonly looked: string[] } {
  const looked: string[] = [];
  return {
    looked,
    list: async (folder) => {
      looked.push(folder);
      const below = paths.flatMap((one) =>
        folder === "." ? [one] : one.startsWith(`${folder}/`) ? [one.slice(folder.length + 1)] : [],
      );
      return [...new Set(below.map((one) => one.split("/")[0]!))].map((name) => ({
        name,
        kind: below.includes(name) ? "file" : "directory",
      }));
    },
    named: async () => undefined,
    kindOf: async (one) => (paths.includes(one) ? "file" : "directory"),
    ...more,
  };
}

describe("a file by the letters of its path", () => {
  it("the name itself first, then its beginning, a word in it, any place in it, and the folders", () => {
    expect(found("cart")).toEqual([
      "src/cart.js",
      "test/cart.test.js",
      "src/tui/ShoppingCart.tsx",
      "src/descartes.ts",
      "docs/carts/how.md",
      "src/shopping-cart/index.ts",
    ]);
    expect(found("CART.JS")).toEqual(["src/cart.js"]);
    expect(found("prices")).toEqual(["src/prices.js"]);
    expect(found("cart", 2)).toEqual(["src/cart.js", "test/cart.test.js"]);
  });

  it("a part of the path, and names in any script", () => {
    expect(found("tui/live")).toEqual(["src/tui/live-controller.ts"]);
    expect(found("मूल्य")).toEqual(["डेटा/मूल्य.csv"]);
  });

  it("the beginnings of words, but no letters that are only scattered over a path", () => {
    expect(found("livecont")).toEqual(["src/tui/live-controller.ts"]);
    const config = [
      "live/controls.md",
      "test/a-live-container.ts",
      "test/live.config.ts",
      "packages/tui/live-controller.ts",
    ];
    expect(matchPaths(files(config), "livecont", 9).map((one) => one.path)).toEqual([
      "packages/tui/live-controller.ts",
      "test/live.config.ts",
      "test/a-live-container.ts",
      "live/controls.md",
    ]);
    expect(found("shcart")).toEqual(["src/tui/ShoppingCart.tsx", "src/shopping-cart/index.ts"]);
    expect(found("maria")).toEqual([]);
    expect(matchPaths(files(["memory/areas/run-in-all.ts"]), "maria", 9)).toEqual([]);
    expect(found("types/node")).toEqual([]);
    expect(found("ppr")).toEqual([]);
  });

  it("what leads out of the project is not searched for", () => {
    const asked = (text: string) => searchedPath(activeMentionToken(text));
    expect(asked("look at @cart")).toBe("cart");
    expect(asked("@cart.js:12-14")).toBe("cart.js");
    for (const text of ["@", "@src/", "@../cart", "@./cart", "@/etc/pas", "@~/cart", "@C:/cart"])
      expect(asked(text)).toBeUndefined();
  });
});

describe("the names of a project", () => {
  it("come from git where there is one, with the folders they stand in, and no folder is read", async () => {
    const project = source([], {
      named: async () => ["src/cart/index.js", "src/cart/index.js", "cart.js", "vendor/cart/"],
      kindOf: async (one) =>
        one === "cart.js" ? undefined : one.endsWith(".js") ? "file" : "directory",
    });
    const { entries, complete } = await createProjectFiles(project).find("cart");
    // cart.js is still in git's list but gone from the disk.
    expect(entries).toEqual([
      { name: "src/cart", kind: "directory" },
      { name: "vendor/cart", kind: "directory" },
      { name: "src/cart/index.js", kind: "file" },
    ]);
    expect([complete, project.looked]).toEqual([true, []]);
  });

  it("are read folder by folder elsewhere, without the folders of git and packages", async () => {
    const project = source([
      "src/cart.js",
      "node_modules/cart/index.js",
      ".git/cart",
      ".github/cart.yml",
    ]);
    const { entries, complete } = await createProjectFiles(project).find("cart");
    expect(entries.map((one) => one.name)).toEqual(["src/cart.js", ".github/cart.yml"]);
    expect(complete).toBe(true);
    expect(project.looked).toEqual([".", "src", ".github"]);
  });

  it("never offers what a message may not name, and follows no link", async () => {
    const project = source(["src/keys.js", "src/keys.env"], {
      kindOf: async (one) => (one.endsWith(".env") ? undefined : "file"),
    });
    const list = project.list;
    const linked = {
      ...project,
      list: async (folder: string) => [
        ...(await list(folder)),
        ...(folder === "." ? [{ name: "keys-elsewhere", kind: "symlink" }] : []),
      ],
    };
    const { entries } = await createProjectFiles(linked).find("keys");
    expect(entries).toEqual([{ name: "src/keys.js", kind: "file" }]);
  });

  it("a path typed whole is offered although the project ignores it, and the answer says whether all was searched", async () => {
    const project = createProjectFiles(
      source(["dist/cart.js"], {
        named: async () => ["src/cart.js"],
        kindOf: async (one) => (["dist/cart.js", "src/cart.js"].includes(one) ? "file" : undefined),
      }),
    );
    const ignored = { name: "dist/cart.js", kind: "file" };
    expect(await project.find("dist/cart.js")).toEqual({
      entries: [ignored],
      complete: true,
      all: true,
    });
    expect((await project.find("dist/ca")).entries).toEqual([]);
    const names = Array.from({ length: 50_001 }, (_, index) => ({
      name: `n${index}`,
      kind: "file",
    }));
    const large = createProjectFiles(source([], { list: async () => names }));
    expect((await large.find("n4999")).all).toBe(false);
  });

  it("looks at eight paths at a time, so that the first rows are there soon", async () => {
    let looked = 0;
    const search = createProjectFiles(
      source([], {
        named: async () => Array.from({ length: 90 }, (_, index) => `src/cart${index + 10}.js`),
        kindOf: async () => {
          looked += 1;
          return "file";
        },
      }),
    );
    const counts: number[] = [];
    for (let complete = false; !complete; ) {
      const found = await search.find("cart");
      counts.push(found.entries.length);
      complete = found.complete;
    }
    expect(counts).toEqual([8, 16, 24]);
    await search.find("cart1");
    expect(looked).toBe(24);
  });

  it("a slow project answers with what is known and says that there is more", async () => {
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const project = source(["cart.js", "deep/cart.ts"]);
    const list = project.list;
    const slow = {
      ...project,
      list: async (folder: string) => {
        if (folder !== ".") await gate;
        return list(folder);
      },
    };
    const search = createProjectFiles(slow);
    const first = await search.find("cart");
    expect(first).toEqual({
      entries: [{ name: "cart.js", kind: "file" }],
      complete: false,
      all: false,
    });
    open();
    const second = await search.find("cart");
    expect(second.entries.map((one) => one.name)).toEqual(["cart.js", "deep/cart.ts"]);
    expect(second.complete).toBe(true);
  });

  it("reads the folders once for many letters", async () => {
    const project = source(SHOP);
    const search = createProjectFiles(project);
    for (const letters of ["c", "ca", "car", "cart"]) await search.find(letters);
    expect(project.looked.filter((folder) => folder === ".")).toHaveLength(1);
  });

  it("a link that git names is not offered, and nobody looks where it leads", async () => {
    const at = mkdtempSync(path.join(tmpdir(), "omega-links-"));
    try {
      const inside = path.join(at, "shop");
      mkdirSync(path.join(inside, "src"), { recursive: true });
      mkdirSync(path.join(at, "outside"));
      writeFileSync(path.join(at, "outside", "link-secret.txt"), "far\n");
      writeFileSync(path.join(inside, "src", "links.js"), "near\n");
      symlinkSync(path.join(at, "outside"), path.join(inside, "linkdir"), "junction");
      for (const args of [
        ["init", "-q"],
        ["add", "-A"],
      ])
        execFileSync("git", args, { cwd: inside, stdio: "ignore" });
      const looked: string[] = [];
      const project = chatProjectFiles(inside, () => ({
        listEntries: async () => [],
        listFiles: async (one) => {
          looked.push(one);
          return readdirSync(path.join(inside, one));
        },
      }));
      expect((await project.find("link")).entries).toEqual([
        { name: "src/links.js", kind: "file" },
      ]);
      // Also not when the whole path is typed, and not out of the folder.
      for (const typed of [
        "linkdir",
        "linkdir/link-secret.txt",
        "src/../../outside/link-secret.txt",
      ])
        expect((await project.find(typed)).entries).toEqual([]);
      expect(looked).toEqual(["src/links.js"]);
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  });

  it("does not look through a home folder, and waits for a chat that is still starting", async () => {
    const at = mkdtempSync(path.join(tmpdir(), "omega-shop-"));
    mkdirSync(path.join(at, "src"));
    writeFileSync(path.join(at, "src", "prices.js"), "\n");
    const project = source(["src/prices.js"]);
    const looks = {
      listEntries: async (folder: string) =>
        (await project.list(folder)) as { name: string; kind: "file" | "directory" }[],
      listFiles: async (): Promise<readonly string[]> => {
        throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
      },
    };
    for (const root of [homedir(), path.dirname(homedir())]) {
      const { entries, complete } = await chatProjectFiles(root, () => looks).find("cart");
      expect([entries, complete]).toEqual([[], true]);
    }
    expect(project.looked).toEqual([]);
    let started = false;
    const search = chatProjectFiles(at, () => (started ? looks : undefined));
    expect(await search.find("prices")).toEqual({ entries: [], complete: false, all: false });
    started = true;
    expect((await search.find("prices")).entries).toEqual([
      { name: "src/prices.js", kind: "file" },
    ]);
    rmSync(at, { recursive: true, force: true });
  });

  it("no key waits for the search, however large the project is", async () => {
    const names = Array.from(
      { length: 200_000 },
      (_, i) => `packages/p${i % 90}/src/some-folder/Cart${i}Controller.test.ts`,
    );
    const search = createProjectFiles(
      source([], { named: async () => names, kindOf: async () => "file" }),
    );
    await search.find("x");
    let longest = 0;
    let before = performance.now();
    const beat = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - before);
      before = now;
    }, 1);
    for (const letters of ["c", "cart1999", "cacont", "nothing"]) {
      for (let complete = false; !complete; ) ({ complete } = await search.find(letters));
    }
    clearInterval(beat);
    expect(longest).toBeLessThan(150);
    expect((await search.find("cart1999")).entries[0]?.name).toContain("/Cart1999Controller");
  });

  it("asking again for the same letters goes through the names once, and other letters end a search", async () => {
    const names = Array.from({ length: 30_000 }, (_, i) => `src/cart${i}.js`);
    const project = source([], { named: async () => names, kindOf: async () => "file" });
    const search = createProjectFiles(project);
    const [, late] = await Promise.all([search.find("car"), search.find("cart29999")]);
    expect(late.entries.map((one) => one.name)).toEqual(["src/cart29999.js"]);
    const first = await search.find("cart");
    const second = await search.find("cart");
    expect(second.entries.slice(0, first.entries.length)).toEqual(first.entries);
  });
});
