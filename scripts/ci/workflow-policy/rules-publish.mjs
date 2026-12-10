// Publish rules of the workflow policy: nothing reaches a public registry without the owner
// (PLAN S7 "protected publish environments and publish-only trusted-publishing credentials").
//
// A publish job is one that holds `id-token: write` (trusted publishing needs it; no registry
// token is allowed at all, see long-lived-publish-token), uses pypa/gh-action-pypi-publish, or runs
// a registry publish command.
//
//   publish-without-protected-environment  a publish job is one of the jobs the policy's
//                                          publish.environments names, in publish.workflow, and
//                                          runs in exactly that protected environment; a local
//                                          action never publishes (fix round 2: a publish command
//                                          inside a composite action was invisible to the job)
//   publish-trigger-not-dispatch-only      the publish workflow (and any workflow with a publish
//                                          job) runs only on workflow_dispatch: no push, tag, PR
//                                          or schedule can start a publish
//   publish-approval-not-verified          a publish job's first script is exactly the policy's
//                                          approval command for that job's environment
//                                          (`node scripts/ci/publish/verify-approval.mjs --environment
//                                          <env>`), with only the checkout of this commit and the Node
//                                          setup before it, and nothing that lets the job go on when
//                                          that command fails or makes it run something else
//
// The approval step's shape is fixed, not just its first words: an exact `run:` (so no `|| true`, no
// `; true`, no second command, no other script), only `name`, `id`, `env` and `run` keys (so no `if:`,
// `continue-on-error`, `shell:` or `working-directory:`), and `env:` holding only the job's own token.
// The job has no `continue-on-error` and no `defaults.run` (nor has the workflow), no NODE_OPTIONS in
// the workflow's or the job's env, no checkout of another repository, ref or path before the approval,
// and no later step whose `if:` calls a status function (success(), failure(), always(), cancelled()):
// with one, a step can run after the approval step failed.
import { containersOf, jobsOf, stepsOf, triggersOf } from "./load.mjs";
import { splitActionRef } from "./rules-supply.mjs";

const PUBLISH_COMMAND = /\b(?:npm|pnpm|yarn)\b[^\n|;&]*\bpublish\b|\btwine\s+upload\b|\b(?:uv|poetry|flit|hatch)\s+publish\b/;
const BEFORE_APPROVAL = new Set(["actions/checkout", "actions/setup-node"]);
const APPROVAL_STEP_KEYS = new Set(["name", "id", "env", "run"]);
const TOKEN_VALUE = /^\$\{\{\s*(?:github\.token|secrets\.GITHUB_TOKEN)\s*\}\}$/i;
const STATUS_FUNCTION = /\b(?:success|failure|always|cancelled)\s*\(/i;
const CHECKOUT_ELSEWHERE = ["repository", "ref", "path"];

/** Why a job counts as publishing, or null. Pure. */
export function publishReason(job) {
  if (job.permissions && typeof job.permissions === "object" && job.permissions["id-token"] === "write") return "it holds id-token: write";
  for (const [, step] of stepsOf(job)) {
    const action = typeof step.uses === "string" ? splitActionRef(step.uses) : null;
    if (action?.repo === "pypa/gh-action-pypi-publish") return "it uses pypa/gh-action-pypi-publish";
    if (typeof step.run === "string" && PUBLISH_COMMAND.test(step.run)) return "it runs a registry publish command";
  }
  return null;
}

function environmentName(job) {
  if (typeof job.environment === "string") return job.environment;
  if (job.environment && typeof job.environment.name === "string") return job.environment.name;
  return null;
}

function finding(workflow, rule, path, message, jobName) {
  return { rule, file: workflow.file, line: workflow.line(path), job: jobName, message };
}

function publishJobs(workflow) {
  return jobsOf(workflow.value).map(([name, job]) => [name, job, publishReason(job)]).filter(([, , reason]) => reason);
}

export const publishWithoutProtectedEnvironment = {
  id: "publish-without-protected-environment",
  appliesTo: ["workflow", "action"],
  check(workflow, { policy }) {
    const out = [];
    if (workflow.kind === "action") {
      for (const { job, path } of containersOf(workflow)) {
        const reason = publishReason({ steps: job.steps });
        if (reason) out.push(finding(workflow, this.id, [...path, "steps"], `this local action publishes (${reason}); publishing happens only in ${policy.publish.workflow}'s own steps, in its protected environments`));
      }
      return out;
    }
    const expected = Object.values(policy.publish.environments);
    for (const [jobName, job, reason] of publishJobs(workflow)) {
      const entry = expected.find((item) => item.job === jobName);
      const env = environmentName(job);
      if (workflow.file !== policy.publish.workflow) {
        out.push(finding(workflow, this.id, ["jobs", jobName], `job ${jobName} publishes (${reason}) outside ${policy.publish.workflow}`, jobName));
      } else if (!entry) {
        out.push(finding(workflow, this.id, ["jobs", jobName], `job ${jobName} publishes (${reason}) but the policy names no protected environment for it`, jobName));
      } else if (env !== entry.name) {
        out.push(finding(workflow, this.id, ["jobs", jobName, "environment"], `job ${jobName} publishes (${reason}) and must run in the protected environment ${entry.name}, not ${env ?? "none"}`, jobName));
      }
    }
    return out;
  },
};

export const publishTriggerNotDispatchOnly = {
  id: "publish-trigger-not-dispatch-only",
  check(workflow, { policy }) {
    if (workflow.file !== policy.publish.workflow && publishJobs(workflow).length === 0) return [];
    const other = triggersOf(workflow.value).filter((name) => name !== "workflow_dispatch");
    return other.map((name) => finding(workflow, this.id, ["on", name], `a publish runs only when dispatched by hand; ${name} must not start one`));
  },
};

/** Why the approval step itself is not the canonical one, or null. Pure. */
export function approvalStepProblem(step, expected) {
  const extra = Object.keys(step).filter((key) => !APPROVAL_STEP_KEYS.has(key));
  if (extra.length > 0) return `sets ${extra.join(", ")}; the approval step has only name, id, env and run`;
  if (step.run.trim() !== expected) return `runs ${JSON.stringify(step.run.trim())}; it must be exactly ${JSON.stringify(expected)}`;
  const env = step.env ?? {};
  if (typeof env !== "object" || Array.isArray(env)) return "has an env: that is not a mapping";
  const bad = Object.entries(env).filter(([key, value]) => !["GH_TOKEN", "GITHUB_TOKEN"].includes(key) || !TOKEN_VALUE.test(String(value).trim()));
  if (bad.length > 0) return `sets ${bad.map(([key]) => key).join(", ")} in env:; only GH_TOKEN or GITHUB_TOKEN = \${{ github.token }}`;
  return null;
}

/** What around a publish job lets it go on past a failed approval, or run other code for it. Pure. */
function jobProblems(workflowValue, job) {
  const problems = [];
  if (job["continue-on-error"] !== undefined && job["continue-on-error"] !== false) problems.push([["continue-on-error"], "sets continue-on-error"]);
  if (job.defaults?.run !== undefined) problems.push([["defaults", "run"], "sets defaults.run (a shell or directory for the approval script)"]);
  if (job.env && typeof job.env === "object" && "NODE_OPTIONS" in job.env) problems.push([["env", "NODE_OPTIONS"], "sets NODE_OPTIONS, which can load code into the approval script"]);
  if (workflowValue.defaults?.run !== undefined) problems.push([null, "inherits the workflow's defaults.run (a shell or directory for the approval script)"]);
  if (workflowValue.env && typeof workflowValue.env === "object" && "NODE_OPTIONS" in workflowValue.env) problems.push([null, "inherits the workflow's NODE_OPTIONS, which can load code into the approval script"]);
  return problems;
}

export const publishApprovalNotVerified = {
  id: "publish-approval-not-verified",
  check(workflow, { policy }) {
    const out = [];
    const entries = Object.values(policy.publish.environments);
    for (const [jobName, job] of publishJobs(workflow)) {
      const entry = entries.find((item) => item.job === jobName);
      if (!entry) continue; // publish-without-protected-environment reports it
      const expected = `${policy.publish.approvalStep} --environment ${entry.name}`;
      const report = (path, message) => out.push(finding(workflow, this.id, ["jobs", jobName, ...path], `job ${jobName} ${message}`, jobName));
      for (const [path, message] of jobProblems(workflow.value, job)) report(path ?? [], message);
      let approvalAt = -1;
      for (const [index, step] of stepsOf(job)) {
        if (typeof step.run === "string") {
          const problem = approvalStepProblem(step, expected);
          if (problem) report(["steps", index, "run"], `approval step ${problem}`);
          approvalAt = index;
          break;
        }
        const action = typeof step.uses === "string" ? splitActionRef(step.uses) : null;
        if (!action || !BEFORE_APPROVAL.has(action.repo)) {
          report(["steps", index], `runs ${step.uses ?? "a step"} before verifying the approval`);
          approvalAt = -2; // reported once
          break;
        }
        const elsewhere = action.repo === "actions/checkout" ? CHECKOUT_ELSEWHERE.filter((key) => step.with?.[key] !== undefined) : [];
        if (elsewhere.length > 0) report(["steps", index, "with"], `checks out ${elsewhere.join(", ")} other than this commit before the approval, so another tree's approval script would run`);
        if (step.if !== undefined || step["continue-on-error"] !== undefined) report(["steps", index], "puts an if: or continue-on-error on a step before the approval");
      }
      if (approvalAt === -1) report([], `never runs ${expected}`);
      for (const [index, step] of stepsOf(job)) {
        if (index > approvalAt && approvalAt >= 0 && typeof step.if === "string" && STATUS_FUNCTION.test(step.if)) {
          report(["steps", index, "if"], `runs a step under if: ${step.if.trim()}, which can run after the approval step failed`);
        }
      }
    }
    return out;
  },
};

export const PUBLISH_RULES = [publishWithoutProtectedEnvironment, publishTriggerNotDispatchOnly, publishApprovalNotVerified];
