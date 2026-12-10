import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function readBuildProject(file: string): ts.ParsedCommandLine {
  const config = ts.readConfigFile(file, ts.sys.readFile);
  expect(config.error).toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(file), undefined, file);
  expect(parsed.errors).toEqual([]);
  return parsed;
}

function buildTestHelpers(dist: string): readonly string[] {
  return readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test-helper.js"))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

it("F7: emits no test helpers in the CLI build", () => {
  const dist = path.resolve(import.meta.dirname, "..", "dist");
  expect(existsSync(path.join(dist, "index.js")), "Run pnpm build in packages/cli before checking dist.").toBe(true);
  expect(buildTestHelpers(dist).map((filename) => path.relative(dist, filename))).toEqual([]);
});

it("F7-DIST-WALK: detects a nested test helper emitted through an import despite its exclusion", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omega-cli-helper-build-"));
  try {
    const config = path.join(dir, "tsconfig.json");
    writeFileSync(config, JSON.stringify({
      compilerOptions: { rootDir: "src", outDir: "dist", types: [], noLib: true },
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test-helper.ts"]
    }));
    mkdirSync(path.join(dir, "src", "chat", "tui"), { recursive: true });
    writeFileSync(path.join(dir, "src", "index.ts"), 'export { fixture } from "./chat/tui/nested.test-helper.js";');
    writeFileSync(path.join(dir, "src", "chat", "tui", "nested.test-helper.ts"), "export const fixture = 1;");

    const project = readBuildProject(config);
    expect(project.fileNames).toEqual([path.join(dir, "src", "index.ts")]);
    const program = ts.createProgram(project.fileNames, project.options);
    expect(program.emit().emitSkipped).toBe(false);
    const dist = path.join(dir, "dist");
    const emittedHelper = path.join(dist, "chat", "tui", "nested.test-helper.js");
    expect(existsSync(emittedHelper)).toBe(true);
    expect(buildTestHelpers(dist)).toEqual([emittedHelper]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
