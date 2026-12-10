// Shared by the publish scripts: the policy they read and their flag parsing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/** The publish block of .github/workflow-policy.json, checked for the fields the scripts read. */
export function loadPublishPolicy(path = join(REPO_ROOT, ".github", "workflow-policy.json")) {
  const policy = JSON.parse(readFileSync(path, "utf8"));
  const publish = policy?.publish;
  const problems = [];
  if (!Array.isArray(publish?.approvers) || publish.approvers.length === 0 || publish.approvers.some((login) => typeof login !== "string" || !login)) problems.push("publish.approvers");
  if (typeof publish?.tagPattern !== "string" || !publish.tagPattern) problems.push("publish.tagPattern");
  if (!publish?.environments || Object.values(publish.environments).some((item) => typeof item?.name !== "string")) problems.push("publish.environments");
  if (publish && publish.repository !== null && !/^[\w.-]+\/[\w.-]+$/.test(String(publish.repository))) problems.push("publish.repository");
  if (problems.length > 0) throw new Error(`the publish policy is unusable (${problems.join(", ")})`);
  return policy;
}

/** `--name value` pairs; every name in `required` must be present. */
export function parseFlags(argv, required = [], optional = []) {
  const known = new Set([...required, ...optional]);
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const name = /^--([a-z][a-z-]*)$/.exec(argv[i])?.[1];
    if (!name || !known.has(name)) throw new Error(`unknown argument ${argv[i]}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    flags[name] = value;
    i += 1;
  }
  for (const name of required) if (flags[name] === undefined) throw new Error(`--${name} is required`);
  return flags;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
