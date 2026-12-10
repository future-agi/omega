// The page's initial chunks leave out the script-run validators: only the recorder (the CLI console) uses them.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { esmFacades, PRELOADED_MODULES, pureXyflowComponents } from "../../build/app-bundle.mjs";
import { initialFiles } from "../../build/budgets.mjs";
import { scriptRunBarrelPlugin } from "../../build/page-plugins.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("Studio page initial load", () => {
  it("does not bundle the script-run validators into an initial chunk", async () => {
    // The same settings and plugins as build/app-bundle.mjs, without writing files.
    const requireHere = createRequire(path.join(packageRoot, "package.json"));
    const result = await build({
      entryPoints: { main: path.join(packageRoot, "src", "app", "main.tsx") },
      outdir: path.join(packageRoot, ".omega-graph-check"),
      entryNames: "[name]-[hash]", chunkNames: "chunk-[hash]", assetNames: "[name]-[hash]",
      bundle: true, splitting: true, format: "esm", platform: "browser",
      target: ["chrome111", "firefox115", "safari16.4"], minify: true, sourcemap: false, jsx: "automatic",
      loader: { ".woff2": "file" }, define: { "process.env.NODE_ENV": '"production"' },
      tsconfig: path.join(packageRoot, "tsconfig.app.json"), absWorkingDir: packageRoot,
      plugins: [esmFacades(requireHere), pureXyflowComponents(), scriptRunBarrelPlugin], metafile: true, write: false, logLevel: "silent"
    });
    const outputs = result.metafile.outputs;
    const entry = Object.entries(outputs).find(([, o]) => o.entryPoint === "src/app/main.tsx");
    expect(entry).toBeDefined();
    // The initial load as the budget counts it: the entry's whole static graph plus the preloaded chunks and theirs.
    const preloads = PRELOADED_MODULES.map((module: string) => Object.entries(outputs).find(([, o]) => o.entryPoint === module)![0]);
    const initial = new Set<string>(initialFiles(result.metafile, entry![0], preloads));
    expect(initial.size).toBeGreaterThan(1);
    const holders = [...initial].filter((file) =>
      Object.keys(outputs[file]!.inputs).some((input) => /studio-protocol\/(src|dist)\/script-run\./.test(input)));
    expect(holders).toEqual([]);
  }, 60_000);
});
