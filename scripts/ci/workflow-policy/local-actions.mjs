// Local actions for the workflow policy (fix round 2). A `uses: $/<path>` or `uses: ./<path>` runs code
// from this repository, so the policy reads that action's metadata file (action.yml, else action.yaml)
// with the same supply and injection rules as a workflow, and follows its own local references in turn.
// Before this round only .github/workflows/*.yml was read: a composite action holding a mutable
// third-party action or an event field in a `run:` passed every check.
//
//   local-action-unreadable   every local reference resolves, inside the repository, to an action
//                             metadata file (a step) or to a workflow file directly in workflowsDir (a
//                             job-level reusable workflow call); anything else is refused, so a
//                             reference the policy cannot read can never pass unread
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { containersOf, isActionFile, localRef, stepsOf } from "./load.mjs";

/** Every local `uses:` of a document: `{ ref, local, path, jobName, jobLevel }`. Pure. */
export function localUsesOf(doc) {
  const out = [];
  if (doc.kind === "workflow") {
    for (const [jobName, job] of Object.entries(doc.value.jobs ?? {})) {
      const local = typeof job?.uses === "string" ? localRef(job.uses) : null;
      if (local) out.push({ ref: job.uses, local, path: ["jobs", jobName, "uses"], jobName, jobLevel: true });
    }
  }
  for (const container of containersOf(doc)) {
    for (const [index, step] of stepsOf(container.job)) {
      const local = typeof step.uses === "string" ? localRef(step.uses) : null;
      if (local) out.push({ ref: step.uses, local, path: [...container.path, "steps", index, "uses"], jobName: container.name, jobLevel: false });
    }
  }
  return out;
}

/**
 * Where a local reference's file is, `{ action, name }` or `{ workflow }`, or `{ problem }` when it
 * cannot be read. `name` is the action file's path from the repository root.
 */
export function resolveLocal(root, local, { jobLevel, workflowsDir }) {
  const rel = normalize(local.path === "" ? "." : local.path);
  if (isAbsolute(local.path) || rel === ".." || rel.startsWith(`..${sep}`)) return { problem: `${local.path} is outside the repository` };
  if (/[@\s]/.test(local.path)) return { problem: `${local.path} is not a plain path (a local reference carries no @ref)` };
  const target = join(root, rel);
  if (jobLevel) {
    if (dirname(rel) !== normalize(workflowsDir) || !/\.ya?ml$/.test(rel)) return { problem: `a reusable workflow lives directly in ${workflowsDir}; ${rel} does not` };
    return existsSync(target) && statSync(target).isFile() ? { workflow: target } : { problem: `${rel} does not exist` };
  }
  for (const file of ["action.yml", "action.yaml"].map((name) => join(target, name))) {
    if (existsSync(file) && statSync(file).isFile()) return { action: file, name: relative(root, file) };
  }
  return { problem: `${rel} has no action.yml or action.yaml` };
}

/** Every tracked action metadata file under `root` (git ls-files), outside the `exclude` directories. */
export function trackedActionFiles(root, exclude = []) {
  const listed = execFileSync("git", ["ls-files", "-z", "--", "*action.yml", "*action.yaml"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return listed
    .split("\0")
    .filter((file) => file && isActionFile(file) && !exclude.some((dir) => file === dir || file.startsWith(`${dir}/`)))
    .sort()
    .map((file) => join(root, file));
}

export const localActionUnreadable = {
  id: "local-action-unreadable",
  appliesTo: ["workflow", "action"],
  check(doc, { policy, root }) {
    const out = [];
    for (const use of localUsesOf(doc)) {
      const resolved = resolveLocal(root, use.local, { jobLevel: use.jobLevel, workflowsDir: policy.workflowsDir });
      if (resolved.problem) {
        out.push({ rule: this.id, file: doc.file, line: doc.line(use.path), job: use.jobName, message: `${use.ref}: ${resolved.problem}, so the policy cannot read what it runs` });
      }
    }
    return out;
  },
};
