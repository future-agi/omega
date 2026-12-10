// Supply-chain rules of the workflow policy: what a workflow or a local action may run (PLAN S7, ASVS
// V10/V14, API10). Every rule here also reads local actions (local-actions.mjs; fix round 2).
//
//   action-not-pinned          every `uses:` names an immutable commit (40 hex), a `$/` path in this
//                              repository (GitHub's self-repository syntax: the action at the
//                              workflow's own commit), or a `docker://` image by `@sha256:` digest;
//                              never a tag or branch, and never a workspace-relative `./` path (a
//                              previous step can change what the workspace holds; zizmor's
//                              self-repository audit refuses it too)
//   action-not-locked          a pinned action is one scripts/ci/security/actions.lock.json reviewed:
//                              its owner/repo is there, the commit is that entry's, and the line's
//                              trailing `# <tag>` comment says that entry's tag
//   unpinned-container-image   a job `container:` or `services:` image, and a Docker action's image,
//                              is a registry image pinned by `@sha256:` digest
//   long-lived-publish-token   no registry token reaches a workflow: publishing is trusted
//                              publishing (OIDC) only, so no NPM/PyPI/twine secret in any spelling
//                              GitHub accepts (`secrets.X`, `secrets['X']`, any letter case), no
//                              secret by a computed name (`secrets[inputs.x]`) or the whole context, no
//                              NODE_AUTH_TOKEN or npm `_auth`/`_authToken`/`_password` setting (as an
//                              `npm_config_*` variable or written into an .npmrc), and no `password:`
//                              for the PyPI publish action
import { isSecretRef, refsOfValue } from "./expressions.mjs";
import { containersOf, jobsOf, stepsOf, stringsOf } from "./load.mjs";

const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /@sha256:[0-9a-f]{64}$/;
const TOKEN_SECRET = /^secrets\.[a-z0-9_]*(?:npm|node_auth|pypi|twine|registry_token|publish)[a-z0-9_]*$/;
const TOKEN_ENV = new Set(["NODE_AUTH_TOKEN", "NPM_TOKEN", "NPM_CONFIG__AUTH", "TWINE_PASSWORD", "TWINE_USERNAME", "PYPI_TOKEN", "PYPI_API_TOKEN", "UV_PUBLISH_TOKEN", "UV_PUBLISH_PASSWORD", "FLIT_PASSWORD", "HATCH_INDEX_AUTH"]);
// npm reads any `npm_config_<key>` variable as the config key, case-insensitively; these keys are credentials.
const NPM_CREDENTIAL = /(?:^|[:/_])_(?:auth|authtoken|password)$|^npm_config_.*(?:_auth|_authtoken|_password|:_auth\w*)$/i;
const NPMRC_CREDENTIAL = /:_(?:auth|authToken|password)\b|\b_authToken\b/i;

/** Every `uses:` of a workflow (job-level reusable workflow calls and steps) or of a composite action. */
function usesOf(workflow) {
  const out = [];
  if (workflow.kind === "workflow") {
    for (const [jobName, job] of jobsOf(workflow.value)) {
      if (typeof job.uses === "string") out.push({ ref: job.uses, path: ["jobs", jobName, "uses"], jobName });
    }
  }
  for (const { name: jobName, job, path: base } of containersOf(workflow)) {
    for (const [index, step] of stepsOf(job)) {
      if (typeof step.uses === "string") out.push({ ref: step.uses, path: [...base, "steps", index, "uses"], jobName, step });
    }
  }
  return out;
}

const isLocal = (ref) => ref.startsWith("./") || ref.startsWith("$/");

/** `owner/repo[/path]@ref` → `{ repo: "owner/repo", ref }`, or null for a local or docker reference. */
export function splitActionRef(ref) {
  if (isLocal(ref) || ref.startsWith("docker://")) return null;
  const at = ref.lastIndexOf("@");
  if (at <= 0) return { repo: ref.split("/").slice(0, 2).join("/"), ref: "" };
  return { repo: ref.slice(0, at).split("/").slice(0, 2).join("/"), ref: ref.slice(at + 1) };
}

function finding(workflow, rule, path, message, jobName) {
  return { rule, file: workflow.file, line: workflow.line(path), job: jobName, message };
}

export const actionNotPinned = {
  id: "action-not-pinned",
  appliesTo: ["workflow", "action"],
  check(workflow) {
    const out = [];
    for (const use of usesOf(workflow)) {
      if (use.ref.startsWith("$/")) continue; // local-action-unreadable and the rules on the action itself read it
      if (use.ref.startsWith("./")) {
        const why = use.step ? "is workspace-relative, so a previous step can change what it runs" : "is not GitHub's self-repository form, which its SHA-pinning policy counts as pinned";
        out.push(finding(workflow, this.id, use.path, `${use.ref} ${why}; write $/${use.ref.slice(2)} (the file at this workflow's own commit; zizmor's self-repository audit refuses ./ too)`, use.jobName));
        continue;
      }
      if (use.ref.startsWith("docker://")) {
        if (!DIGEST.test(use.ref)) out.push(finding(workflow, this.id, use.path, `${use.ref} is not pinned by @sha256: digest`, use.jobName));
        continue;
      }
      const parts = splitActionRef(use.ref);
      if (!SHA.test(parts.ref)) {
        out.push(finding(workflow, this.id, use.path, `${use.ref} is a mutable reference; pin ${parts.repo} by its full commit SHA`, use.jobName));
      }
    }
    return out;
  },
};

export const actionNotLocked = {
  id: "action-not-locked",
  appliesTo: ["workflow", "action"],
  check(workflow, { lock }) {
    const out = [];
    for (const use of usesOf(workflow)) {
      const parts = splitActionRef(use.ref);
      if (!parts || !SHA.test(parts.ref)) continue; // action-not-pinned reports it
      const entry = lock.actions?.[parts.repo];
      if (!entry) {
        out.push(finding(workflow, this.id, use.path, `${parts.repo} is not in the actions lock; review it and add its release there first`, use.jobName));
        continue;
      }
      if (entry.commit !== parts.ref) {
        out.push(finding(workflow, this.id, use.path, `${parts.repo}@${parts.ref} is not the locked commit ${entry.commit} (${entry.tag})`, use.jobName));
        continue;
      }
      const text = workflow.lines[workflow.line(use.path) - 1] ?? "";
      const comment = /#\s*(\S+)\s*$/.exec(text)?.[1];
      if (comment !== entry.tag) {
        out.push(finding(workflow, this.id, use.path, `the pin of ${parts.repo} must end with "# ${entry.tag}", the locked tag (found ${comment ? `"# ${comment}"` : "no comment"})`, use.jobName));
      }
    }
    return out;
  },
};

export const unpinnedContainerImage = {
  id: "unpinned-container-image",
  appliesTo: ["workflow", "action"],
  check(workflow) {
    const out = [];
    const runs = workflow.kind === "action" ? workflow.value.runs : null;
    if (runs?.using === "docker") {
      const image = String(runs.image ?? "");
      if (!image.startsWith("docker://")) out.push(finding(workflow, this.id, ["runs", "image"], `this Docker action builds ${image || "its image"} from the repository at run time; name a docker:// image pinned by @sha256: digest`));
      else if (!DIGEST.test(image)) out.push(finding(workflow, this.id, ["runs", "image"], `image ${image} is not pinned by @sha256: digest`));
    }
    for (const [jobName, job] of workflow.kind === "workflow" ? jobsOf(workflow.value) : []) {
      const images = [];
      if (typeof job.container === "string") images.push([job.container, ["jobs", jobName, "container"]]);
      else if (job.container && typeof job.container.image === "string") images.push([job.container.image, ["jobs", jobName, "container", "image"]]);
      for (const [name, service] of Object.entries(job.services ?? {})) {
        if (typeof service === "string") images.push([service, ["jobs", jobName, "services", name]]);
        else if (service && typeof service.image === "string") images.push([service.image, ["jobs", jobName, "services", name, "image"]]);
      }
      for (const [image, path] of images) {
        if (!DIGEST.test(image)) out.push(finding(workflow, this.id, path, `image ${image} is not pinned by @sha256: digest`, jobName));
      }
    }
    return out;
  },
};

export const longLivedPublishToken = {
  id: "long-lived-publish-token",
  appliesTo: ["workflow", "action"],
  check(workflow) {
    const out = [];
    for (const [text, path] of stringsOf(workflow.value)) {
      for (const ref of new Set(refsOfValue(text, path).filter((item) => isSecretRef(item) && (TOKEN_SECRET.test(item) || item === "secrets" || item.endsWith(".*"))))) {
        const what = TOKEN_SECRET.test(ref) ? "is a long-lived registry token" : `reads ${ref === "secrets" ? "the whole secrets context" : "a secret whose name is computed"}, which can carry a registry token`;
        out.push(finding(workflow, this.id, path, `${ref} ${what}; name the one secret a step needs, and publish with trusted publishing (OIDC)`));
      }
      if (NPMRC_CREDENTIAL.test(text)) out.push(finding(workflow, this.id, path, "this value sets an npm registry credential (_auth, _authToken or _password); publish with trusted publishing (OIDC) instead"));
    }
    const envBlocks = workflow.kind === "workflow" ? [[workflow.value.env, ["env"]]] : [];
    for (const { job, path: base } of containersOf(workflow)) {
      if (workflow.kind === "workflow") envBlocks.push([job.env, [...base, "env"]]);
      for (const [index, step] of stepsOf(job)) {
        envBlocks.push([step.env, [...base, "steps", index, "env"]]);
        if (splitActionRef(String(step.uses ?? ""))?.repo === "pypa/gh-action-pypi-publish" && step.with && typeof step.with === "object" && ("password" in step.with || "user" in step.with)) {
          out.push(finding(workflow, this.id, [...base, "steps", index, "with"], "the PyPI publish action is given a user or password; it publishes with trusted publishing only"));
        }
      }
    }
    for (const [env, path] of envBlocks) {
      for (const key of Object.keys(env && typeof env === "object" ? env : {})) {
        if (TOKEN_ENV.has(key.toUpperCase()) || NPM_CREDENTIAL.test(key)) {
          out.push(finding(workflow, this.id, [...path, key], `${key} carries a registry credential; publish with trusted publishing (OIDC) instead`));
        }
      }
    }
    return out;
  },
};

export const SUPPLY_RULES = [actionNotPinned, actionNotLocked, unpinnedContainerImage, longLivedPublishToken];
