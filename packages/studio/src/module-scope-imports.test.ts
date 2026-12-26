/**
 * module-scope.ts loads with a few small files only. The CLI asks it for a path or a command in places where nothing else
 * of Studio is needed; when it pulled in the manifest readers, each such place also loaded all of @omega/core.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { claimProjectCoreAdmission } from "./worker/project-core-admission.js";
import {
  admittedProjectCoreRoot,
  withProjectCoreEntries,
} from "./worker/project-core-entry-scope.js";

/** The modules a source file loads: every static import or re-export that is not a type only. */
function loadedBy(file: string): string[] {
  const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gmu, "");
  return [
    ...source.matchAll(/^(?:import|export)\s+(?!type\b)(?:[^;"']*?\sfrom\s+)?["']([^"']+)["']/gmu),
  ].map((match) => match[1]!);
}

it("module-scope loads only Node's own modules and four small files of Studio", () => {
  const files = new Set<string>(),
    packages = new Set<string>(),
    todo = [path.join(import.meta.dirname, "module-scope.ts")];
  for (let file = todo.pop(); file !== undefined; file = todo.pop()) {
    if (files.has(file)) continue;
    files.add(file);
    for (const name of loadedBy(file)) {
      if (name.startsWith("."))
        todo.push(path.resolve(path.dirname(file), name.replace(/\.js$/u, ".ts")));
      else if (!name.startsWith("node:")) packages.add(name);
    }
  }
  expect([...packages]).toEqual([]);
  expect(
    [...files]
      .map((file) => path.relative(import.meta.dirname, file).replaceAll(path.sep, "/"))
      .sort(),
  ).toEqual([
    "boundary/contracts.ts",
    "boundary/private-runtime-bridge.ts",
    "module-scope.ts",
    "worker/launch-policy.ts",
    "worker/project-core-admission.ts",
  ]);
});

it("the admission can be claimed once only, by the module that checks the entries", () => {
  expect(withProjectCoreEntries).toBeTypeOf("function");
  expect(() => claimProjectCoreAdmission()).toThrow(/already claimed/u);
  expect(admittedProjectCoreRoot("file:///nothing")).toBeUndefined();
});
