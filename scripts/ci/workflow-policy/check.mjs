#!/usr/bin/env node
// The repository's GitHub Actions policy check (PLAN S7; READINESS L26). It reads every workflow
// under .github/workflows and every local action (action.yml / action.yaml) the repository tracks or a
// workflow or action references, with the rules in rules-supply.mjs, rules-access.mjs,
// rules-publish.mjs, rules-integrity.mjs and local-actions.mjs, against .github/workflow-policy.json
// and scripts/ci/security/actions.lock.json.
//
//   node scripts/ci/workflow-policy/check.mjs                      # the repository; exit 1 on a finding
//   node scripts/ci/workflow-policy/check.mjs --file <a.yml> ...   # named files only (the seeds), and the
//                                                                  # local actions they reference
//   node scripts/ci/workflow-policy/check.mjs --json <out.json>    # also write the findings and the files read
//
// Exit 0: no finding. 1: at least one finding. 2: the policy, the lock or the arguments are unusable,
// or the workflow directory holds an entry the gate would not read (an upper-case ZZ.YML, a README, a
// subdirectory, a symlink: load.mjs listWorkflowFiles), so nothing was checked (fail closed). Needs `npm ci --ignore-scripts --prefix scripts/ci` once.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isActionFile, listWorkflowFiles, loadDocument } from "./load.mjs";
import { localActionUnreadable, localUsesOf, resolveLocal, trackedActionFiles } from "./local-actions.mjs";
import { ACCESS_RULES } from "./rules-access.mjs";
import { INTEGRITY_RULES } from "./rules-integrity.mjs";
import { PUBLISH_RULES } from "./rules-publish.mjs";
import { SUPPLY_RULES } from "./rules-supply.mjs";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const RULES = [...SUPPLY_RULES, ...ACCESS_RULES, ...PUBLISH_RULES, localActionUnreadable, ...INTEGRITY_RULES];
export const RULE_IDS = ["unsupported-yaml", ...RULES.map((rule) => rule.id)];
// The self-test's seeds (scripts/ci/security/selftest/expected.json seedDir): their actions are planted
// defects, read only when a workflow or action references one.
const SEED_DIR = JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/security/selftest/expected.json"), "utf8")).seedDir;

/** Throws unless the policy has every field the rules read. Pure. */
export function validatePolicy(policy) {
  const problems = [];
  if (policy?.schemaVersion !== 1) problems.push("schemaVersion must be 1");
  for (const key of ["workflowsDir", "actionsLock"]) if (typeof policy?.[key] !== "string") problems.push(`${key} must be a path`);
  for (const key of ["untrustedTriggers", "forbiddenTriggers"]) if (!Array.isArray(policy?.[key])) problems.push(`${key} must be a list`);
  if (!policy?.writeScopes || typeof policy.writeScopes !== "object") problems.push("writeScopes must be a mapping");
  const required = Object.entries(policy?.requiredChecks ?? {}).filter(([file]) => !file.startsWith("$"));
  if (required.length === 0 || required.some(([, jobs]) => !Array.isArray(jobs) || jobs.length === 0 || jobs.some((job) => typeof job !== "string"))) {
    problems.push("requiredChecks must map each workflow file to the job ids the ruleset requires");
  }
  const publish = policy?.publish;
  if (!publish || typeof publish.workflow !== "string") problems.push("publish.workflow must be a file name");
  if (!Array.isArray(publish?.approvers) || publish.approvers.length === 0) problems.push("publish.approvers must name at least one login");
  if (typeof publish?.approvalStep !== "string" || !publish.approvalStep) problems.push("publish.approvalStep must be a command");
  const environments = Object.values(publish?.environments ?? {});
  if (environments.length === 0 || environments.some((item) => typeof item?.name !== "string" || typeof item?.job !== "string")) {
    problems.push("publish.environments must map each registry to { name, job }");
  }
  if (problems.length > 0) throw new Error(`workflow policy is unusable: ${problems.join("; ")}`);
  return policy;
}

/** An action file's name in findings: its path from the repository root (absolute when outside it). */
function actionName(root, file) {
  const rel = relative(root, file);
  return rel.startsWith("..") || isAbsolute(rel) ? file : rel;
}

/**
 * Check the given workflow and action files and, transitively, every local action they reference
 * (a reference that does not resolve is a local-action-unreadable finding). Returns `{ findings, files }`:
 * the findings sorted by file and line, and every file read, in the order read.
 */
export function checkDocuments(files, { policy, lock }, { root = REPO_ROOT } = {}) {
  const findings = [];
  const queue = files.map((file) => resolve(file));
  const seen = new Set(queue);
  const read = [];
  while (queue.length > 0) {
    const file = queue.shift();
    read.push(file);
    const { workflow: doc, findings: loadFindings } = loadDocument(file, isActionFile(file) ? actionName(root, file) : file);
    findings.push(...loadFindings);
    if (!doc) continue;
    for (const rule of RULES) if ((rule.appliesTo ?? ["workflow"]).includes(doc.kind)) findings.push(...rule.check(doc, { policy, lock, root }));
    for (const use of localUsesOf(doc)) {
      const resolved = resolveLocal(root, use.local, { jobLevel: use.jobLevel, workflowsDir: policy.workflowsDir });
      const next = resolved.action ?? resolved.workflow;
      if (next && !seen.has(resolve(next))) {
        seen.add(resolve(next));
        queue.push(resolve(next));
      }
    }
  }
  return { findings: findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule)), files: read };
}

/** Every finding for the given workflow or action files and the local actions they reference. */
export function checkWorkflows(files, loaded, options) {
  return checkDocuments(files, loaded, options).findings;
}

/**
 * The files the repository's workflow gate reads: every workflow in workflowsDir and every tracked
 * action file outside the seed directory (git ls-files); checkDocuments adds what they reference.
 */
export function repositoryInputs(root, policy) {
  return [...listWorkflowFiles(join(root, policy.workflowsDir)), ...trackedActionFiles(root, [SEED_DIR])];
}

/** Load the policy and the lock it names, from a repository root. */
export function loadPolicy(root = REPO_ROOT, policyPath = join(root, ".github", "workflow-policy.json")) {
  const policy = validatePolicy(JSON.parse(readFileSync(policyPath, "utf8")));
  const lock = JSON.parse(readFileSync(join(root, policy.actionsLock), "utf8"));
  if (!lock.actions || typeof lock.actions !== "object") throw new Error(`${policy.actionsLock} has no actions mapping`);
  return { policy, lock };
}

function parseArgs(argv) {
  const args = { files: [], json: null, root: REPO_ROOT, policy: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === "--file") args.files.push(resolve(value()));
    else if (arg === "--json") args.json = resolve(value());
    else if (arg === "--root") args.root = resolve(value());
    else if (arg === "--policy") args.policy = resolve(value());
    else throw new Error(`unknown argument ${arg}`);
  }
  return args;
}

function main() {
  let args;
  let loaded;
  let files;
  try {
    args = parseArgs(process.argv.slice(2));
    loaded = loadPolicy(args.root, args.policy ?? undefined);
    files = args.files.length > 0 ? args.files : repositoryInputs(args.root, loaded.policy);
    if (files.length === 0) throw new Error("no workflow file to check");
  } catch (error) {
    console.error(`workflow-policy: ${error.message} (nothing was checked)`);
    process.exit(2);
  }
  const { findings, files: read } = checkDocuments(files, loaded, { root: args.root });
  for (const item of findings) console.log(`${item.file}:${item.line}: [${item.rule}] ${item.message}`);
  const actions = read.filter(isActionFile).length;
  const summary = `workflow-policy: ${read.length - actions} workflow file(s), ${actions} local action(s), ${RULES.length + 1} rules, ${findings.length} finding(s)`;
  if (args.json) {
    mkdirSync(dirname(args.json), { recursive: true });
    writeFileSync(args.json, `${JSON.stringify({ files: read.map((file) => actionName(args.root, file)), rules: RULE_IDS, findings }, null, 2)}\n`);
  }
  console.log(summary);
  process.exit(findings.length === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
