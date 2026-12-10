// GCP-only real source emission for the RSI dependency closure. Not a typecheck.
// Core and memory sources are from the SAME R38-admitted commit as the tests.
// No stub index, hardening substitute, intrinsic opt-out, or copied build cache.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
if (process.platform !== "linux") throw new Error("RSIGOV build is GCP/Linux only");
const root = process.cwd();
const out = resolve(".omega/rsigov-t0");
const tools = resolve(".omega/rsigov-build-tools");
mkdirSync(out, { recursive: true });
mkdirSync(tools, { recursive: true });
const home = resolve(tools, "home");
mkdirSync(home, { recursive: true });
const env = { PATH: process.env.PATH, HOME: home, NO_COLOR: "1", GIT_NO_LAZY_FETCH: "1",
  NPM_CONFIG_USERCONFIG: "/dev/null", NPM_CONFIG_GLOBALCONFIG: resolve(tools, "absent-global-npmrc"), NPM_CONFIG_CACHE: resolve(tools, "npm-cache") };
const records = [];
const save = () => writeFileSync(resolve(out, "setup.json"), JSON.stringify({ node: process.version, platform: process.platform,
  buildKind: "real TypeScript source emission (--noCheck), not typecheck validation", hardeningOptOut: false,
  modelCalls: 0, records }, null, 2) + "\n");
function run(label, command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8", timeout: 1200000, maxBuffer: 16 * 1024 * 1024 });
  writeFileSync(resolve(out, `${label}.log`), (result.stdout || "") + (result.stderr || ""));
  records.push({ label, command, args, exit: result.status, signal: result.signal, error: result.error?.message ?? null });
  save();
  if (result.status !== 0) process.exit(result.status || 1);
}
writeFileSync(resolve(tools, "package.json"), JSON.stringify({ private: true, name: "rsigov-runtime-build-tools", version: "0.0.0" }));
run("install", "npm", ["install", "--prefix", tools, "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", "typescript@5.8.3", "@types/node@22.15.21", "zod@3.25.76"]);
const modules = resolve(tools, "node_modules");
symlinkSync(modules, resolve(root, "node_modules"), "dir");
mkdirSync(resolve(modules, "@omega"), { recursive: true });
for (const pkg of ["memory", "core"]) symlinkSync(resolve(root, "packages", pkg), resolve(modules, "@omega", pkg), "dir");
const tsc = resolve(modules, "typescript/bin/tsc");
for (const pkg of ["memory", "core"]) {
  run(`build-${pkg}`, process.execPath, [resolve("scripts/build-package-dist.mjs"), process.execPath, tsc, "-p", "tsconfig.json", "--noCheck"], resolve("packages", pkg));
}
for (const file of ["packages/core/dist/index.js", "packages/core/dist/harden-entry-point.js", "packages/core/dist/harden-intrinsics.js", "packages/memory/dist/index.js"]) {
  if (!existsSync(resolve(file))) throw new Error(`Missing actual emitted dependency: ${file}`);
  records.push({ file, sha256: createHash("sha256").update(readFileSync(resolve(file))).digest("hex") });
}
save();
console.log(JSON.stringify({ setup: "READY", kind: "source-emitted runtime dependency closure", typecheck: "NOT_CLAIMED" }));
