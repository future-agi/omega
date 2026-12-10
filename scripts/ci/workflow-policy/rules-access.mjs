// Access rules of the workflow policy: who can make a workflow run what, with which token
// (PLAN S7, ASVS V14, API8). The two step rules (untrusted-expression-in-run and
// checkout-persists-credentials) also read every local composite action's steps (local-actions.mjs).
//
//   forbidden-trigger             no `pull_request_target` or `workflow_run`: both run with the base
//                                 repository's secrets and write token on behalf of a fork's change
//   untrusted-expression-in-run   no `${{ }}` in a `run:` script (or github-script's `script:`) that
//                                 reads anything but a short list of values no outsider controls;
//                                 an event field, an input or a step output goes through `env:`
//   secrets-in-untrusted-trigger  a workflow an outsider can trigger (pull_request, issues, ...) uses
//                                 no secret but GITHUB_TOKEN (not even `toJSON(secrets)`), and never
//                                 `secrets: inherit`
//   top-level-permissions         the workflow-level token is `permissions: {}`
//   job-permissions-missing       every job names its own `permissions:` mapping (`{}` allowed)
//   write-permission-not-allowed  a job holds a write scope only where the policy's writeScopes
//                                 names that workflow file, job and scope
//   self-hosted-runner            jobs run only on GitHub-hosted runners; no staging or rig VM is
//                                 ever a runner of this public repository
//   checkout-persists-credentials every actions/checkout sets `persist-credentials: false`
//   job-timeout-missing           every job that runs steps has `timeout-minutes`
//
// Expressions are read the way GitHub reads them (expressions.mjs): from the parsed YAML value (so an
// expression split over two lines is one expression), delimited by GitHub's own scan (a `}}` inside a
// string literal does not end one), and with context and property names compared case-insensitively
// (`${{ SECRETS.X }}` and `${{ GITHUB.EVENT.ISSUE.TITLE }}` are the same references as their lower-case
// spellings). An `if:` is an expression even without `${{ }}`.
import { contextRefs, isSecretRef, refsOfValue } from "./expressions.mjs";
import { containersOf, jobsOf, stepsOf, stringsOf, triggersOf } from "./load.mjs";
import { splitActionRef } from "./rules-supply.mjs";

export { contextRefs } from "./expressions.mjs";

/** Contexts a `run:` script may interpolate: set by GitHub, not by whoever opened the event. */
const SAFE_CONTEXTS = new Set([
  "github.sha", "github.run_id", "github.run_number", "github.run_attempt", "github.workspace",
  "github.repository", "github.repository_owner", "github.repository_id", "github.server_url",
  "github.api_url", "github.job", "github.event_name", "github.ref_type", "github.action_path",
  "runner.temp", "runner.os", "runner.arch", "runner.name", "runner.tool_cache", "runner.workspace",
  "job.status",
]);
const SAFE_PATTERNS = [/^steps\.[A-Za-z_][\w-]*\.(outcome|conclusion)$/];
const HOSTED_LABEL = /^(ubuntu|windows|macos)-(latest|\d[\w.-]*)$/;

function finding(workflow, rule, path, message, jobName) {
  return { rule, file: workflow.file, line: workflow.line(path), job: jobName, message };
}

export function isSafeContext(ref) {
  const name = ref.toLowerCase();
  return SAFE_CONTEXTS.has(name) || SAFE_PATTERNS.some((pattern) => pattern.test(name));
}

export const forbiddenTrigger = {
  id: "forbidden-trigger",
  check(workflow, { policy }) {
    return triggersOf(workflow.value)
      .filter((name) => policy.forbiddenTriggers.includes(name))
      .map((name) => finding(workflow, this.id, ["on", name], `the ${name} trigger runs with the base repository's secrets and write token for an outside change; use pull_request`));
  },
};

export const untrustedExpressionInRun = {
  id: "untrusted-expression-in-run",
  appliesTo: ["workflow", "action"],
  check(workflow) {
    const out = [];
    for (const { name: jobName, job, path: base } of containersOf(workflow)) {
      for (const [index, step] of stepsOf(job)) {
        const scripts = [];
        if (typeof step.run === "string") scripts.push([step.run, [...base, "steps", index, "run"]]);
        const action = typeof step.uses === "string" ? splitActionRef(step.uses) : null;
        if (action?.repo === "actions/github-script" && typeof step.with?.script === "string") {
          scripts.push([step.with.script, [...base, "steps", index, "with", "script"]]);
        }
        for (const [script, path] of scripts) {
          const unsafe = [...new Set(contextRefs(script).filter((ref) => !isSafeContext(ref)))];
          if (unsafe.length > 0) {
            out.push(finding(workflow, this.id, path, `${unsafe.join(", ")} is interpolated into a script; pass it through env: and quote the variable`, jobName));
          }
        }
      }
    }
    return out;
  },
};

export const secretsInUntrustedTrigger = {
  id: "secrets-in-untrusted-trigger",
  check(workflow, { policy }) {
    const outside = triggersOf(workflow.value).filter((name) => policy.untrustedTriggers.includes(name));
    if (outside.length === 0) return [];
    const out = [];
    for (const [text, path] of stringsOf(workflow.value)) {
      for (const ref of new Set(refsOfValue(text, path).filter(isSecretRef))) {
        const what = ref === "secrets" ? "the whole secrets context" : ref;
        out.push(finding(workflow, this.id, path, `${what} is read by a workflow ${outside.join("/")} can trigger; keep secrets out of it`, path[0] === "jobs" ? path[1] : undefined));
      }
    }
    for (const [jobName, job] of jobsOf(workflow.value)) {
      if (typeof job.secrets === "string" && job.secrets.trim().toLowerCase() === "inherit") {
        out.push(finding(workflow, this.id, ["jobs", jobName, "secrets"], `secrets: inherit hands every secret to a workflow ${outside.join("/")} can trigger`, jobName));
      }
    }
    return out;
  },
};

export const topLevelPermissions = {
  id: "top-level-permissions",
  check(workflow) {
    const permissions = workflow.value.permissions;
    const empty = permissions && typeof permissions === "object" && !Array.isArray(permissions) && Object.keys(permissions).length === 0;
    if (empty) return [];
    const shown = permissions === undefined ? "missing (the repository default applies)" : JSON.stringify(permissions);
    return [finding(workflow, this.id, ["permissions"], `the workflow-level token must be permissions: {} and each job name its own scopes; it is ${shown}`)];
  },
};

export const jobPermissionsMissing = {
  id: "job-permissions-missing",
  check(workflow) {
    const out = [];
    for (const [jobName, job] of jobsOf(workflow.value)) {
      const permissions = job.permissions;
      if (permissions === undefined) {
        out.push(finding(workflow, this.id, ["jobs", jobName], `job ${jobName} does not name its permissions`, jobName));
      } else if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
        out.push(finding(workflow, this.id, ["jobs", jobName, "permissions"], `job ${jobName} uses permissions: ${JSON.stringify(permissions)}; name each scope`, jobName));
      }
    }
    return out;
  },
};

export const writePermissionNotAllowed = {
  id: "write-permission-not-allowed",
  check(workflow, { policy }) {
    const out = [];
    const allowedFor = policy.writeScopes?.[workflow.file] ?? {};
    for (const [jobName, job] of jobsOf(workflow.value)) {
      const permissions = job.permissions;
      if (!permissions || typeof permissions !== "object") continue;
      for (const [scope, level] of Object.entries(permissions)) {
        if (level === "write" && !(allowedFor[jobName] ?? []).includes(scope)) {
          out.push(finding(workflow, this.id, ["jobs", jobName, "permissions", scope], `${scope}: write in job ${jobName} is not in the policy's writeScopes for ${workflow.file}`, jobName));
        }
      }
    }
    return out;
  },
};

export const selfHostedRunner = {
  id: "self-hosted-runner",
  check(workflow) {
    const out = [];
    for (const [jobName, job] of jobsOf(workflow.value)) {
      if (job.uses !== undefined) continue; // a reusable workflow call has no runner of its own
      const runsOn = job["runs-on"];
      const labels = typeof runsOn === "string" ? [runsOn] : Array.isArray(runsOn) ? runsOn : null;
      const bad = labels === null ? [JSON.stringify(runsOn)] : labels.filter((label) => !HOSTED_LABEL.test(String(label)));
      if (bad.length > 0) {
        out.push(finding(workflow, this.id, ["jobs", jobName, "runs-on"], `job ${jobName} runs on ${bad.join(", ")}; only GitHub-hosted runner labels are allowed`, jobName));
      }
    }
    return out;
  },
};

export const checkoutPersistsCredentials = {
  id: "checkout-persists-credentials",
  appliesTo: ["workflow", "action"],
  check(workflow) {
    const out = [];
    for (const { name: jobName, job, path: base } of containersOf(workflow)) {
      for (const [index, step] of stepsOf(job)) {
        const action = typeof step.uses === "string" ? splitActionRef(step.uses) : null;
        if (action?.repo !== "actions/checkout") continue;
        const persist = step.with?.["persist-credentials"];
        if (persist !== false && persist !== "false") {
          out.push(finding(workflow, this.id, [...base, "steps", index, "uses"], "actions/checkout must set persist-credentials: false, so no later step or artifact carries the token", jobName));
        }
      }
    }
    return out;
  },
};

export const jobTimeoutMissing = {
  id: "job-timeout-missing",
  check(workflow) {
    return jobsOf(workflow.value)
      .filter(([, job]) => job.uses === undefined && job["timeout-minutes"] === undefined)
      .map(([jobName]) => finding(workflow, this.id, ["jobs", jobName], `job ${jobName} has no timeout-minutes`, jobName));
  },
};

export const ACCESS_RULES = [
  forbiddenTrigger, untrustedExpressionInRun, secretsInUntrustedTrigger, topLevelPermissions,
  jobPermissionsMissing, writePermissionNotAllowed, selfHostedRunner, checkoutPersistsCredentials, jobTimeoutMissing,
];
