// The graph map is not part of the page's first load (build/budgets.mjs): the map pane, React Flow, dagre's layout
// and the hand-offs layer drawn on the map come in a chunk of their own, fetched once the page has started.
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function pageInputs(): Promise<{ readonly initial: ReadonlySet<string>; readonly later: ReadonlySet<string> }> {
  const requireHere = createRequire(path.join(packageRoot, "package.json"));
  const esbuild = await import(pathToFileURL(requireHere.resolve("esbuild")).href) as typeof import("esbuild");
  const mainFile = path.join(packageRoot, "src", "app", "main.tsx");
  // The page's own build options (build/app-bundle.mjs), kept in memory.
  const result = await esbuild.build({
    entryPoints: { main: mainFile }, outdir: path.join(packageRoot, ".omega-size-probe"), entryNames: "[name]-[hash]", chunkNames: "chunk-[hash]",
    bundle: true, splitting: true, format: "esm", platform: "browser", target: ["chrome111", "firefox115", "safari16.4"], minify: true,
    jsx: "automatic", loader: { ".woff2": "file" }, define: { "process.env.NODE_ENV": '"production"' },
    tsconfig: path.join(packageRoot, "tsconfig.app.json"), absWorkingDir: packageRoot, metafile: true, write: false, logLevel: "silent"
  });
  const outputs = result.metafile.outputs;
  const entry = Object.entries(outputs).find(([, output]) => output.entryPoint !== undefined && path.resolve(packageRoot, output.entryPoint) === mainFile);
  if (entry === undefined) throw new Error("no entry script");
  const initialFiles = new Set([entry[0], ...entry[1].imports.filter((item) => item.kind === "import-statement" && !item.external).map((item) => item.path)]);
  const initial = new Set<string>();
  const later = new Set<string>();
  for (const [file, output] of Object.entries(outputs)) {
    if (!file.endsWith(".js")) continue;
    for (const [input, used] of Object.entries(output.inputs)) if (used.bytesInOutput > 0) (initialFiles.has(file) ? initial : later).add(input);
  }
  return { initial, later };
}

const inPackage = (inputs: ReadonlySet<string>, name: string): boolean => [...inputs].some((input) => input.includes(`/node_modules/${name}/`));

describe("the page's first load", () => {
  it("leaves the graph map, React Flow, dagre and the hand-offs layer to a later chunk", async () => {
    const { initial, later } = await pageInputs();
    const shown = (name: string): readonly [string, boolean, boolean] => [name, inPackage(initial, name) || initial.has(name), inPackage(later, name) || later.has(name)];
    expect(["src/graph/Canvas.tsx", "src/handoffs/HandoffsLayer.tsx", "@xyflow/react", "@xyflow/system", "@dagrejs/dagre"].map(shown)).toEqual([
      ["src/graph/Canvas.tsx", false, true], ["src/handoffs/HandoffsLayer.tsx", false, true],
      ["@xyflow/react", false, true], ["@xyflow/system", false, true], ["@dagrejs/dagre", false, true]
    ]);
  }, 120_000);
});
