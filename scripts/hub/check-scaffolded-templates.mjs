#!/usr/bin/env node
/**
 * The templates `omega hub new` writes from, checked the way a person gets them. For each template folder
 * of packages/hub/template (base, mcp, plugin, skill), a fresh temp folder of entries gets one entry written
 * by @omega/hub's scaffoldFiles with the inputs `omega hub new <id> --kind <kind> --author <handle>` passes
 * (packages/cli/src/hub/hub-new.ts). Then the built CLI runs, with OMEGA_HUB_DIR naming that folder,
 * `omega hub check <id> --record` (the step `omega hub new` prints next; it writes demo.cast) and
 * `omega hub check <id>` (what CI runs on a committed entry: R1-R15, the template's main.test.ts included).
 * Run by the hub job of .github/workflows/ci.yml after `pnpm build`.
 *
 *   node scripts/hub/check-scaffolded-templates.mjs [--template base|mcp|plugin|skill]...
 *
 * Keyless, like every hub check: no key, and nothing past loopback (the runner preload's network guard).
 * It stops at the first failure, and removes each temp folder when its template is done, pass or fail.
 *
 * Exit codes: 0 every template passes; 1 a template failed (its name and the check's output are printed);
 * 2 bad arguments, or the CLI is not built.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scaffoldFiles, todayUtc } from "../../packages/hub/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI = path.join(ROOT, "packages", "cli", "dist", "index.js");

/** Each template folder and the kind scaffolded from it; base is the folder of `omega hub new`'s default kind, agent. */
export const TEMPLATES = [
  { template: "base", kind: "agent" },
  { template: "mcp", kind: "mcp" },
  { template: "plugin", kind: "plugin" },
  { template: "skill", kind: "skill" }
];

/** A GitHub handle, not the placeholder `omega hub check` refuses (R1). */
const AUTHOR = "octocat";

/** The templates to check, in TEMPLATES order: every one, or those named by --template. */
export function parseArgs(argv) {
  const names = TEMPLATES.map((item) => item.template);
  const chosen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== "--template") throw new Error(`unknown argument ${arg}; this script takes --template <${names.join("|")}>`);
    const value = argv[++index];
    if (value === undefined) throw new Error("--template needs a value");
    if (!names.includes(value)) throw new Error(`--template takes one of ${names.join(", ")}`);
    chosen.add(value);
  }
  return TEMPLATES.filter((item) => chosen.size === 0 || chosen.has(item.template));
}

/** The built CLI, as the hub job runs it: `node packages/cli/dist/index.js hub <args>`. */
function omegaHub(args, { cwd, hubDir }) {
  const run = spawnSync(process.execPath, [CLI, "hub", ...args], { cwd, env: { ...process.env, OMEGA_HUB_DIR: hubDir }, encoding: "utf8", timeout: 10 * 60 * 1000 });
  return { code: run.status ?? 1, output: `${run.stdout ?? ""}${run.stderr ?? ""}${run.error ? `${run.error.message}\n` : ""}` };
}

const indent = (text) => text.trimEnd().split("\n").map((line) => `    ${line}`).join("\n");

/** One template: scaffold it into a fresh folder of entries, then both checks. Returns the failure, or null. */
function checkTemplate({ template, kind }) {
  const id = `my-${kind}`;
  const root = mkdtempSync(path.join(os.tmpdir(), `omega-hub-template-${template}-`));
  try {
    const hubDir = path.join(root, "hub");
    const target = path.join(hubDir, id);
    for (const file of scaffoldFiles({ id, kind, author: AUTHOR, added: todayUtc() })) {
      const to = path.join(target, file.rel);
      mkdirSync(path.dirname(to), { recursive: true });
      writeFileSync(to, file.content);
    }
    for (const args of [["check", id, "--record"], ["check", id]]) {
      const command = `omega hub ${args.join(" ")}`;
      const run = omegaHub(args, { cwd: root, hubDir });
      console.log(`${run.code === 0 ? "PASS" : "FAIL"} ${template} (kind ${kind}): ${command}\n${indent(run.output)}`);
      if (run.code !== 0) return `${template}: ${command} exited with code ${run.code}`;
    }
    return null;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function main() {
  let templates;
  try {
    templates = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (!existsSync(CLI)) {
    console.error(`${path.relative(ROOT, CLI)} is missing: run pnpm build first.`);
    return 2;
  }
  for (const item of templates) {
    const failure = checkTemplate(item);
    if (failure) {
      console.error(`Template ${failure}: a new entry from this template does not pass omega hub check.`);
      return 1;
    }
  }
  console.log(`All ${templates.length} templates pass omega hub check, scaffolded.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main();
