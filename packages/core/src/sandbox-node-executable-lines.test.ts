import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The CLI release bundle allows these modules' starts of the current Node only by reviewed rows that hash the exact
// bundled line (scripts/release/load-sites.mjs NODE_EXECUTABLE_SITE_ROWS). A line that also names a module-level binding
// (`path`, a constant) changes whenever the bundler renames that binding for another chunk layout, and the row silently
// stops matching. So each read of `process.execPath` stands alone on its own line, bound to one function-local name.
// The bundler also renames a function-local name that some other module in the same chunk binds at top level (scope
// hoisting puts every module's top-level names in one scope), so each name is one nothing else in the workspace binds.
const here = path.dirname(fileURLToPath(import.meta.url));
const packagesDir = path.resolve(here, "..", "..");
const READS = {
  "sandbox-linux-mount-confinement.ts": ["sandboxMountProbeCurrentNode", "sandboxSocketProbeCurrentNode"],
  "sandbox.ts": ["sandboxEgressBridgeCurrentNode"]
} as const;
const NAMES = Object.values(READS).flat();

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "dist" || name === "dist-bundle" || name.startsWith(".")) return [];
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?[jt]sx?)$/u.test(name) ? [full] : [];
  });
}

describe("Core sandbox reads of the current Node executable", () => {
  for (const [file, names] of Object.entries(READS)) {
    it(`NODE-EXEC-LINES ${file}: every process.execPath read stands alone on its reviewed line`, () => {
      const lines = readFileSync(path.join(here, file), "utf8").split("\n");
      const code = lines.filter((text) => text.includes("process.execPath") && !/^\s*(\/\/|\*)/u.test(text));
      expect(code.map((text) => text.trim())).toEqual(names.map((name) => `const ${name} = process.execPath;`));
    });
  }

  it("NODE-EXEC-NAMES no other workspace source binds these names, so the bundler never renames them", () => {
    const own = new Set([...Object.keys(READS).map((file) => path.join(here, file)), fileURLToPath(import.meta.url)]);
    const others: string[] = [];
    for (const dir of readdirSync(packagesDir)) {
      const src = path.join(packagesDir, dir);
      if (!statSync(src).isDirectory()) continue;
      for (const file of sourceFiles(src)) {
        if (own.has(file)) continue;
        const text = readFileSync(file, "utf8");
        for (const name of NAMES) if (new RegExp(`\\b${name}\\b`, "u").test(text)) others.push(`${path.relative(packagesDir, file)}: ${name}`);
      }
    }
    expect(others).toEqual([]);
    for (const [file, names] of Object.entries(READS)) {
      const text = readFileSync(path.join(here, file), "utf8");
      for (const name of names) expect(text.match(new RegExp(`\\b${name}\\b`, "gu"))?.length ?? 0, `${file}: ${name} is declared once and used once`).toBe(2);
    }
  });
});
