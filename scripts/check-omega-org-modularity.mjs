#!/usr/bin/env node
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

export const OMEGA_ORG_MODULARITY_LIMITS = Object.freeze({
  rootLines: 4250,
  rootBytes: 250_000,
  componentLines: 1000,
  componentBytes: 65_536,
});

function lineCount(text) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/).length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

export function inspectOmegaOrgModularity(repoRoot, limits = OMEGA_ORG_MODULARITY_LIMITS) {
  const rootFile = resolve(repoRoot, "rsi/runtime/omega-org.mjs");
  const componentDir = resolve(repoRoot, "rsi/runtime/omega-org");
  const rootText = readFileSync(rootFile, "utf8");
  const rootStats = {
    file: "rsi/runtime/omega-org.mjs",
    lines: lineCount(rootText),
    bytes: statSync(rootFile).size,
  };
  const components = readdirSync(componentDir)
    .filter((name) => name.endsWith(".mjs"))
    .sort()
    .map((name) => {
      const file = resolve(componentDir, name);
      const text = readFileSync(file, "utf8");
      return {
        name,
        file: "rsi/runtime/omega-org/" + name,
        lines: lineCount(text),
        bytes: statSync(file).size,
        importsRoot: /(?:from\s+|import\s*\()["']\.\.\/omega-org\.mjs["']/.test(text),
        importsComponents: [...text.matchAll(/(?:from\s+|import\s*\()["']\.\/([^"']+\.mjs)["']/g)].map((match) => match[1]),
      };
    });

  const importedComponents = new Set(
    [...rootText.matchAll(/from\s+["']\.\/omega-org\/([^"']+\.mjs)["']/g)].map((match) => match[1]),
  );
  const oversizedComponents = components.filter((entry) => (
    entry.lines > limits.componentLines || entry.bytes > limits.componentBytes
  ));
  const componentByName = new Map(components.map((entry) => [entry.name, entry]));
  const reachableComponents = new Set(importedComponents);
  const queue = [...reachableComponents];
  while (queue.length) {
    const current = componentByName.get(queue.shift());
    if (!current) continue;
    for (const dependency of current.importsComponents) {
      if (reachableComponents.has(dependency)) continue;
      reachableComponents.add(dependency);
      queue.push(dependency);
    }
  }
  const missingComponents = [...reachableComponents].filter((name) => !componentByName.has(name));
  const orphanComponents = components.filter((entry) => !reachableComponents.has(entry.name));
  const rootBackImports = components.filter((entry) => entry.importsRoot);
  const failures = [];

  if (rootStats.lines > limits.rootLines) failures.push(`root lines ${rootStats.lines} > ${limits.rootLines}`);
  if (rootStats.bytes > limits.rootBytes) failures.push(`root bytes ${rootStats.bytes} > ${limits.rootBytes}`);
  if (oversizedComponents.length) {
    failures.push("oversized components: " + oversizedComponents.map((entry) => `${entry.name}(${entry.lines} lines/${entry.bytes} bytes)`).join(", "));
  }
  if (missingComponents.length) failures.push("component imports not found: " + missingComponents.join(", "));
  if (orphanComponents.length) failures.push("components not imported by root: " + orphanComponents.map((entry) => entry.name).join(", "));
  if (rootBackImports.length) failures.push("components importing root: " + rootBackImports.map((entry) => entry.name).join(", "));

  return {
    ok: failures.length === 0,
    limits,
    root: rootStats,
    components,
    oversizedComponents,
    missingComponents,
    orphanComponents,
    rootBackImports,
    failures,
  };
}

const thisFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === thisFile) {
  const repoRoot = resolve(dirname(thisFile), "..");
  const report = inspectOmegaOrgModularity(repoRoot);
  const largest = [...report.components].sort((a, b) => b.lines - a.lines || b.bytes - a.bytes)[0];
  console.log(`[omega-org-modularity] root=${report.root.lines} lines/${report.root.bytes} bytes components=${report.components.length} largest=${largest.name}:${largest.lines} lines/${largest.bytes} bytes`);
  for (const failure of report.failures) console.error("  FAIL " + failure);
  process.exitCode = report.ok ? 0 : 1;
}
