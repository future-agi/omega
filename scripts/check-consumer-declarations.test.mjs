// Compiles the declarations @omega/core and @omega/memory publish the way a strict consumer on TypeScript's defaults
// does: strict, NodeNext, skipLibCheck off and exactOptionalPropertyTypes off. The workspace builds with
// exactOptionalPropertyTypes and skipLibCheck on, so its own build never checks the emitted .d.ts this way.
// Needs the built packages: it runs in pnpm typecheck, which pnpm verify runs after pnpm build.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["core", "memory"];

/** The `types` file of every export a package publishes, as absolute paths. */
function publishedDeclarations(dir) {
  const manifest = JSON.parse(readFileSync(path.join(ROOT, "packages", dir, "package.json"), "utf8"));
  return Object.values(manifest.exports ?? {})
    .map((entry) => (entry !== null && typeof entry === "object" ? entry.types : undefined))
    .filter((file) => typeof file === "string")
    .map((file) => path.join(ROOT, "packages", dir, file));
}

test("the declarations @omega/core and @omega/memory publish compile for a default strict consumer", () => {
  const files = PACKAGES.flatMap(publishedDeclarations);
  assert.ok(files.length > PACKAGES.length, "each package publishes typed exports");
  assert.deepEqual(files.filter((file) => !existsSync(file)).map((file) => path.relative(ROOT, file)), [], "build the workspace first (pnpm build)");
  const dir = path.join(ROOT, ".omega", "consumer-declarations");
  mkdirSync(dir, { recursive: true });
  // Type pins: option fields the docs promise on the published types. Test files are outside every package's tsc
  // program, so a pin there would never be compiled; this one is.
  const pins = path.join(dir, "option-pins.mts");
  writeFileSync(pins, [
    'import type { VertexAnthropicProviderOptions } from "../../packages/core/dist/index.js";',
    'export const vertexAnthropicBetas: Pick<VertexAnthropicProviderOptions, "betas" | "contextManagement" | "promptCacheTtl"> = {',
    '  betas: ["example-beta-2025-01-01"],',
    '  contextManagement: { edits: [{ type: "clear_tool_uses_20250919" }] },',
    '  promptCacheTtl: "1h"',
    "};",
    ""
  ].join("\n"));
  files.push(pins);
  const config = path.join(dir, "tsconfig.json");
  writeFileSync(config, `${JSON.stringify({
    compilerOptions: {
      target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022", "DOM", "DOM.Iterable"],
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"]
    },
    files
  }, null, 2)}\n`);
  const tsc = createRequire(path.join(ROOT, "package.json")).resolve("typescript/bin/tsc");
  const result = spawnSync(process.execPath, [tsc, "-p", config, "--pretty", "false"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const errors = `${result.stdout}\n${result.stderr}`.split("\n").filter((line) => /error TS\d+/.test(line))
    .map((line) => line.split(`${ROOT}${path.sep}`).join(""));
  assert.deepEqual(errors, [], "a consumer compiling these declarations gets no errors");
  assert.equal(result.status, 0, `tsc exited ${result.status}`);
});
