// The host names the admitted roots with the spelling the worker's checks compare with (realpathSync.native). On Windows a
// drive letter typed in lower case, a short (8.3) name and a `subst` drive are other spellings of the same folder, and only
// the native call returns the stored one: with the other the worker refused to start in such a folder.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertCanonicalDirectory } from "../boundary/policy.js";
import { importProjectDependency, PUBLISHED_CORE } from "../module-scope.js";
import { resolveInstalledRuntime, studioProjectRoot } from "./installed-runtime.js";
import { withProjectCoreEntries } from "./project-core-entry-scope.js";

const scratches: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-path-spelling-")));
  scratches.push(dir);
  return dir;
}

/** The same folder with the drive letter in the other case, as `cd c:\project` leaves it. */
const otherDrive = (file: string): string =>
  (file[0] === file[0]!.toLowerCase() ? file[0]!.toUpperCase() : file[0]!.toLowerCase()) +
  file.slice(1);

describe("the admitted roots carry the native spelling", () => {
  it("takes the project root from the native real path", () => {
    const dir = scratch();
    vi.spyOn(realpathSync, "native").mockImplementation(((file: string) =>
      file === dir ? `${dir}-stored` : file) as typeof realpathSync.native);
    expect(studioProjectRoot({ kind: "workflow", modulePath: "wf.mjs", cwd: dir })).toBe(
      `${dir}-stored`,
    );
  });
});

describe.runIf(process.platform === "win32")(
  "a project opened with the drive letter in the other case",
  () => {
    it("names both roots as the worker checks them", () => {
      const root = studioProjectRoot({ kind: "project", path: otherDrive(scratch()) });
      expect(() => assertCanonicalDirectory(root!)).not.toThrow();
      const here = otherDrive(fileURLToPath(import.meta.url));
      const runtime = resolveInstalledRuntime(pathToFileURL(here), here);
      expect(() => assertCanonicalDirectory(runtime.installedRuntimeRoot)).not.toThrow();
    });

    it("loads the project's published core through pnpm's link", async () => {
      const root = scratch();
      writeFileSync(path.join(root, "entry.mjs"), "export const workflow = {};\n");
      writeFileSync(
        path.join(root, "omega.studio.json"),
        JSON.stringify({
          entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }],
        }),
      );
      const store = path.join(
        root,
        "node_modules",
        ".pnpm",
        "@future-agi+omega-core@1.0.0",
        "node_modules",
        PUBLISHED_CORE,
      );
      mkdirSync(store, { recursive: true });
      writeFileSync(
        path.join(store, "package.json"),
        JSON.stringify({
          name: PUBLISHED_CORE,
          version: "1.0.0",
          type: "module",
          exports: { ".": { import: "./index.mjs" } },
        }),
      );
      writeFileSync(path.join(store, "index.mjs"), "export const spellingProbe = true;\n");
      mkdirSync(path.join(root, "node_modules", "@future-agi"));
      symlinkSync(store, path.join(root, "node_modules", PUBLISHED_CORE), "junction");
      const typed = otherDrive(root);
      const loaded = await withProjectCoreEntries({ kind: "project", path: typed }, () =>
        importProjectDependency(pathToFileURL(path.join(typed, "entry.mjs")).href, {
          execArgv: [],
          nodeOptions: "",
          preserveSymlinks: "",
          preserveSymlinksMain: "",
        }),
      );
      expect(loaded[0]?.["spellingProbe"]).toBe(true);
    });
  },
);
