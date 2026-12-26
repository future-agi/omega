import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// On Node 22 an AsyncLocalStorage stays switched on for the life of the process once `run` was called on it, and every
// later promise pays for it. So production code makes each one once, as a constant at the top level of its module. For an
// owner that is made again and again (a run, a turn, a session, a store) use the AsyncScope of the package.
const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));

/** Places that are not a top-level constant, and why each makes at most one object. */
const ONCE_PER_PROCESS: Readonly<Record<string, string>> = {
  "core/src/context-repair-policy-scope.ts":
    "kept on globalThis under one symbol, so two copies of core share it",
  "core/src/model-stream-stall.ts": "made on first use and kept in a module variable",
  "core/src/society-runtime.ts": "made on first use and kept in a module variable",
};

function sources(): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (
        /\.[cm]?[jt]sx?$/.test(entry.name) &&
        !/\.(?:test|spec|fixture|test-helper)\./.test(entry.name)
      ) {
        const text = readFileSync(file, "utf8");
        if (text.includes("async_hooks"))
          found.set(relative(PACKAGES, file).split(sep).join("/"), text);
      }
    }
  };
  for (const entry of readdirSync(PACKAGES, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (readdirSync(join(PACKAGES, entry.name)).includes("src"))
      walk(join(PACKAGES, entry.name, "src"));
  }
  return found;
}

/** Lines that make an object or a hook which stays switched on, except constants at the top level of a module. */
export function madeMoreThanOnce(text: string): string[] {
  return text
    .split("\n")
    .filter(
      (line) =>
        !/^\s*(?:\/\/|\/?\*)/.test(line) &&
        /\bnew AsyncLocalStorage\b|\bextends AsyncLocalStorage\b|\bcreateHook\(/.test(line) &&
        !/^(?:export )?const \w+ = new AsyncLocalStorage\b/.test(line),
    );
}

describe("AsyncLocalStorage census", () => {
  const files = sources();

  it("makes every AsyncLocalStorage once per process", () => {
    expect(files.size).toBeGreaterThan(50);
    const found = [...files].flatMap(([file, text]) =>
      madeMoreThanOnce(text).map((line) => `${file}: ${line.trim()}`),
    );
    expect(
      found.filter((entry) => ONCE_PER_PROCESS[entry.slice(0, entry.indexOf(":"))] === undefined),
      "make it a constant at the top level of the module, or use AsyncScope (async-scope.ts of the package) for an owner that is made again and again",
    ).toEqual([]);
    expect(found.map((entry) => entry.slice(0, entry.indexOf(":"))).sort()).toEqual(
      Object.keys(ONCE_PER_PROCESS).sort(),
    );
  });

  it("finds one that is made per call, per instance or in a subclass", () => {
    expect(
      madeMoreThanOnce(
        [
          "const a = new AsyncLocalStorage<string>();",
          "export const b = new AsyncLocalStorage();",
          "// new AsyncLocalStorage in a comment",
          "  const c = new AsyncLocalStorage<string>();",
          "  private readonly d = new AsyncLocalStorage<string>();",
          "const make = () => new AsyncLocalStorage<string>();",
          "class E extends AsyncLocalStorage<string> {}",
          "createHook({ init() {} }).enable();",
        ].join("\n"),
      ),
    ).toHaveLength(5);
  });

  it("keeps the AsyncScope of the packages one and the same", () => {
    const copies = [...files].filter(([file]) => file.endsWith("/src/async-scope.ts"));
    expect(copies.map(([file]) => file).sort()).toEqual([
      "browser-tools-provider/src/async-scope.ts",
      "cli/src/async-scope.ts",
      "core/src/async-scope.ts",
      "studio/src/async-scope.ts",
    ]);
    expect(new Set(copies.map(([, text]) => text)).size).toBe(1);
  });
});
