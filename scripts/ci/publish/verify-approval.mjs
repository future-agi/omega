#!/usr/bin/env node
// The first script of every publish job in publish.yml (the workflow policy requires it there):
// prove from GitHub itself that the owner approved this run for this environment, and that the
// environment is protected the way the policy says, before anything is downloaded or published.
//
//   GH_TOKEN=<the job token> node scripts/ci/publish/verify-approval.mjs --environment npm-publish
//
// GitHub makes a job that targets a protected environment wait for a required reviewer. This script
// does not trust that the environment is configured: it reads, with the job's token (actions: read),
//   1. GET /repos/{repo}/environments/{env}: a required_reviewers rule naming an approver from the
//      policy as a User, can_admins_bypass false, and custom deployment policies only;
//   2. GET /repos/{repo}/environments/{env}/deployment-branch-policies: tag policies only, each
//      exactly the policy's tagPattern (so no branch can deploy to it);
//   3. GET /repos/{repo}/actions/runs/{run_id}/approvals: an `approved` review of this environment by
//      an approver, and no rejection of it.
// Any HTTP failure, missing token or unexpected shape refuses. Exit 0 approved; 1 refused; 2 usage.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPublishPolicy, parseFlags } from "./lib.mjs";

/** Every reason the environment's protection falls short of the policy. Pure. */
export function environmentProblems(environment, branchPolicies, { approvers, tagPattern }) {
  const problems = [];
  const reviewersRule = (environment?.protection_rules ?? []).find((rule) => rule?.type === "required_reviewers");
  const users = (reviewersRule?.reviewers ?? []).filter((item) => item?.type === "User").map((item) => item.reviewer?.login);
  if (!reviewersRule) problems.push("it has no required reviewers, so a job in it starts without anyone's approval");
  else if (!users.some((login) => approvers.includes(login))) problems.push(`none of its required reviewers (${users.join(", ") || "no user"}) is a policy approver (${approvers.join(", ")})`);
  if (environment?.can_admins_bypass !== false) problems.push("repository admins can bypass its protection (can_admins_bypass is not false)");
  const deploy = environment?.deployment_branch_policy;
  if (!deploy || deploy.custom_branch_policies !== true || deploy.protected_branches !== false) {
    problems.push("its deployment policy is not 'selected tags only' (deployment_branch_policy must be custom, not protected branches)");
  }
  const policies = branchPolicies?.branch_policies;
  if (!Array.isArray(policies) || policies.length === 0) problems.push("it lists no deployment tag policy");
  else {
    for (const item of policies) {
      if (item?.type !== "tag" || item?.name !== tagPattern) problems.push(`its deployment policy ${item?.type ?? "?"}:${item?.name ?? "?"} is not exactly tag:${tagPattern}`);
    }
  }
  return problems;
}

/** Every reason the run's approvals do not show the owner's go for this environment. Pure. */
export function approvalProblems(approvals, environmentName, approvers) {
  if (!Array.isArray(approvals)) return ["GitHub returned no approval list for this run"];
  const forThis = approvals.filter((item) => (item?.environments ?? []).some((env) => env?.name === environmentName));
  const problems = [];
  const rejected = forThis.filter((item) => item?.state === "rejected");
  if (rejected.length > 0) problems.push(`${rejected.map((item) => item.user?.login).join(", ")} rejected ${environmentName} for this run`);
  const approved = forThis.filter((item) => item?.state === "approved" && approvers.includes(item.user?.login));
  if (approved.length === 0) {
    const others = forThis.filter((item) => item?.state === "approved").map((item) => item.user?.login);
    problems.push(others.length > 0 ? `${environmentName} was approved by ${others.join(", ")}, who is not a policy approver (${approvers.join(", ")})` : `nobody approved ${environmentName} for this run`);
  }
  return problems;
}

/** Read the three GitHub resources; any failure is a refusal. `fetchImpl` is injectable for tests. */
export async function verifyApproval({ environmentName, env, policy, fetchImpl = fetch }) {
  const token = env.GH_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  const runId = env.GITHUB_RUN_ID;
  const api = (env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const missing = [["GH_TOKEN", token], ["GITHUB_REPOSITORY", repo], ["GITHUB_RUN_ID", runId]].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length > 0) return { ok: false, problems: [`${missing.join(", ")} is not set, so the approval cannot be read from GitHub`] };
  if (!Object.values(policy.publish.environments).some((item) => item.name === environmentName)) {
    return { ok: false, problems: [`${environmentName} is not a publish environment in the policy`] };
  }
  const get = async (path) => {
    const response = await fetchImpl(`${api}${path}`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" } });
    if (!response.ok) throw new Error(`GET ${path} answered ${response.status}`);
    return response.json();
  };
  const name = encodeURIComponent(environmentName);
  try {
    const environment = await get(`/repos/${repo}/environments/${name}`);
    const branchPolicies = await get(`/repos/${repo}/environments/${name}/deployment-branch-policies`);
    const approvals = await get(`/repos/${repo}/actions/runs/${encodeURIComponent(runId)}/approvals`);
    const { approvers, tagPattern } = policy.publish;
    const problems = [
      ...environmentProblems(environment, branchPolicies, { approvers, tagPattern }).map((text) => `environment ${environmentName}: ${text}`),
      ...approvalProblems(approvals, environmentName, approvers),
    ];
    return { ok: problems.length === 0, problems };
  } catch (error) {
    return { ok: false, problems: [`could not read the approval from GitHub: ${error.message}`] };
  }
}

async function main() {
  let flags;
  let policy;
  try {
    flags = parseFlags(process.argv.slice(2), ["environment"]);
    policy = loadPublishPolicy();
  } catch (error) {
    console.error(`verify-approval: ${error.message}`);
    process.exit(2);
  }
  const result = await verifyApproval({ environmentName: flags.environment, env: process.env, policy });
  if (!result.ok) {
    for (const problem of result.problems) console.error(`verify-approval: refused: ${problem}`);
    process.exit(1);
  }
  console.log(`verify-approval: ${flags.environment} is protected as the policy requires and an approver approved run ${process.env.GITHUB_RUN_ID}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
