#!/usr/bin/env node
// actionlint and zizmor over everything the repository's workflow gate reads: every workflow in
// .github/workflows, every tracked local action (action.yml / action.yaml) and every local action a
// workflow or action references (the workflow policy's own file list, check.mjs), plus
// .github/dependabot.yml. Both run through adapters.mjs, never as bare binaries, so no in-tree setting
// can quiet them: actionlint reads the kit's empty config (-config-file, so a committed
// .github/actionlint.yaml is never read) with the pinned ShellCheck, and zizmor runs with --no-ignores
// (an inline `# zizmor: ignore[...]` hides nothing) on explicit files with the kit's config.
//
//   node scripts/ci/security/workflow-scan.mjs --tools <dir> [--out <receipt.json>]
//
// Fix round 2 of OSS-CI-PUBLIC: CI ran `zizmor .github/workflows` and `actionlint .github/workflows/*.yml`
// as bare binaries, so a local composite action was never read and an inline ignore comment held.
// Exit 0 no finding; 1 a finding; 2 usage, an unusable policy, or a tool that failed to run.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocuments, loadPolicy, REPO_ROOT, repositoryInputs } from "../workflow-policy/check.mjs";
import { isActionFile } from "../workflow-policy/load.mjs";
import { actionlint, zizmor } from "./adapters.mjs";

const ZIZMOR_CONFIG = join(REPO_ROOT, "scripts/ci/security/zizmor.yml");

/** The files each tool reads, relative to `root`: `{ workflows, actions, other }`. */
export function scanInputs(root = REPO_ROOT, loaded = loadPolicy(root)) {
  const { files } = checkDocuments(repositoryInputs(root, loaded.policy), loaded, { root });
  const rel = files.map((file) => relative(root, file)).filter((file) => !file.startsWith(".."));
  const outside = files.filter((file) => relative(root, file).startsWith(".."));
  if (outside.length > 0) throw new Error(`a local reference resolves outside the repository: ${outside.join(", ")}`);
  const dependabot = [".github/dependabot.yml", ".github/dependabot.yaml"].filter((file) => existsSync(join(root, file)));
  return { workflows: rel.filter((file) => !isActionFile(file)), actions: rel.filter(isActionFile), other: dependabot };
}

/** Run both tools; returns `{ inputs, findings }`. `loaded` is the policy and lock (default: `root`'s). */
export function workflowScan(tools, root = REPO_ROOT, loaded = loadPolicy(root)) {
  const inputs = scanInputs(root, loaded);
  if (inputs.workflows.length === 0) throw new Error("no workflow file to scan");
  const findings = [
    ...actionlint(tools, inputs.workflows, root),
    ...zizmor(tools, [...inputs.workflows, ...inputs.actions, ...inputs.other], root, ZIZMOR_CONFIG),
  ];
  return { inputs, findings };
}

function main() {
  const argv = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--(tools|out)$/.exec(argv[i])?.[1];
    if (!name || argv[i + 1] === undefined) {
      console.error(`workflow-scan: unknown or incomplete argument ${argv[i]}`);
      process.exit(2);
    }
    flags[name] = argv[i + 1];
  }
  if (!flags.tools) {
    console.error("workflow-scan: --tools <dir> is required");
    process.exit(2);
  }
  let result;
  try {
    const paths = JSON.parse(readFileSync(join(resolve(flags.tools), "tools.json"), "utf8")).paths;
    result = workflowScan(paths);
  } catch (error) {
    console.error(`workflow-scan: ${error.message} (nothing was checked)`);
    process.exit(2);
  }
  for (const item of result.findings) console.log(`${item.file}:${item.line}: [${item.tool} ${item.rule}] ${item.message ?? ""}`.trimEnd());
  const { workflows, actions, other } = result.inputs;
  console.log(`workflow-scan: actionlint over ${workflows.length} workflow(s); zizmor over ${workflows.length} workflow(s), ${actions.length} local action(s) and ${other.length} other file(s); ${result.findings.length} finding(s)`);
  if (flags.out) {
    mkdirSync(dirname(resolve(flags.out)), { recursive: true });
    writeFileSync(resolve(flags.out), `${JSON.stringify(result, null, 2)}\n`);
  }
  process.exit(result.findings.length === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
