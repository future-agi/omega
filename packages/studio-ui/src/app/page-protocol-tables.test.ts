import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { esmFacades, pureProtocolEnums, pureXyflowComponents } from "../../build/app-bundle.mjs";
import { scriptRunBarrelPlugin } from "../../build/page-plugins.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("Studio page protocol tables", () => {
  it("leaves the server's OpenAPI operation and schema tables out of every chunk", async () => {
    const requireHere = createRequire(path.join(packageRoot, "package.json"));
    const result = await build({
      entryPoints: { main: path.join(packageRoot, "src", "app", "main.tsx") },
      outdir: path.join(packageRoot, ".omega-graph-check"),
      entryNames: "[name]-[hash]", chunkNames: "chunk-[hash]", assetNames: "[name]-[hash]",
      bundle: true, splitting: true, format: "esm", platform: "browser",
      target: ["chrome111", "firefox115", "safari16.4"], minify: true, sourcemap: false, jsx: "automatic",
      loader: { ".woff2": "file" }, define: { "process.env.NODE_ENV": '"production"' },
      tsconfig: path.join(packageRoot, "tsconfig.app.json"), absWorkingDir: packageRoot,
      plugins: [esmFacades(requireHere), pureXyflowComponents(), scriptRunBarrelPlugin, pureProtocolEnums()],
      write: false, logLevel: "silent"
    });
    const scripts = result.outputFiles.filter((file) => file.path.endsWith(".js")).map((file) => file.text);
    expect(scripts.length).toBeGreaterThan(1);
    // Only the OpenAPI document reads these: the response entries every operation table builds, and a schema's descriptions.
    for (const text of scripts) {
      expect(text).not.toContain("StudioErrorBody");
      expect(text).not.toContain("The loopback URL of the deployment");
      expect(text).not.toContain('operationId:"get');
    }
  }, 120_000);
});
