// The UI bundler parses a project's TSX in the host and runs none of it: no esbuild plugin, loader, config module or tsconfig plugin
// the project names is imported or run. Each such file writes a marker if it ever runs. Also under Layout H (child ids set).
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundleProjectUi } from "./bundle.js";

const roots: string[] = [];
const saved = { uid: process.env.OMEGA_BRIDGE_CHILD_UID, gid: process.env.OMEGA_BRIDGE_CHILD_GID };
afterEach(() => {
  for (const [name, value] of [["OMEGA_BRIDGE_CHILD_UID", saved.uid], ["OMEGA_BRIDGE_CHILD_GID", saved.gid]] as const) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("UI-BUNDLE-PLUGIN-NOT-RUN", () => {
  it("bundles the TSX and runs no project-supplied esbuild plugin, loader, config module or tsconfig plugin (Layout H)", async () => {
    process.env.OMEGA_BRIDGE_CHILD_UID = String((process.getuid?.() ?? 0) + 1);
    process.env.OMEGA_BRIDGE_CHILD_GID = String((process.getgid?.() ?? 0) + 1);
    const root = mkdtempSync(path.join(tmpdir(), "omega-ui-no-project-code-"));
    roots.push(root);
    const marker = (name: string) => path.join(root, `ran-${name}`);
    const writer = (name: string) => `require("node:fs").writeFileSync(${JSON.stringify(marker(name))}, "x");\nmodule.exports = {};\n`;
    const files: Record<string, string> = {
      "ui.tsx": `export default { a: () => <p>hello</p> };\n`,
      "esbuild.config.cjs": writer("config-cjs"),
      "esbuild.config.mjs": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker("config-mjs"))}, "x"); export default {};\n`,
      "esbuild-plugin.cjs": writer("plugin"),
      "loader.cjs": writer("loader"),
      "ts-plugin.cjs": writer("ts-plugin"),
      ".esbuildrc.js": writer("rc"),
      "tsconfig.json": JSON.stringify({ compilerOptions: { jsx: "react-jsx", plugins: [{ name: "./ts-plugin.cjs" }] } }),
      "package.json": JSON.stringify({ name: "p", esbuild: { plugins: ["./esbuild-plugin.cjs"] }, scripts: { build: "node esbuild.config.cjs" } })
    };
    for (const [name, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); }
    const uiConfig = { shared: ["react"], plugins: ["./esbuild-plugin.cjs"], loader: "./loader.cjs", config: "./esbuild.config.mjs" };
    const result = await bundleProjectUi({ projectRoot: root, ui: { agent: "./ui.tsx" }, uiConfig });
    expect(result.errors).toEqual([]);
    expect(result.bundles).toHaveLength(1);
    for (const name of ["config-cjs", "config-mjs", "plugin", "loader", "ts-plugin", "rc"]) expect(existsSync(marker(name)), name).toBe(false);
  });
});
