// Reading GitHub Actions workflow files and action metadata files (action.yml / action.yaml) for
// the workflow policy (check.mjs).
//
// A policy check is only as good as its parser: a construct the checker reads differently from
// GitHub could hide a job, a step or a permission from it. So the loader refuses, as a finding,
// every YAML feature the repository's workflows do not use and a reader could misjudge: anchors,
// aliases and merge keys (one node visible at two places), explicit tags, more than one document,
// duplicate keys (GitHub keeps the last one; a reviewer reads the first) and any parse error.
//
// A parsed file is a document `{ kind, file, value, line, lines }`: kind "workflow" (file is its base
// name, as GitHub and the policy's writeScopes name it) or "action" (file is its path from the
// repository root). Rules read steps through containersOf(), so a composite action's steps get the
// same supply and injection rules as a job's (fix round 2: local actions were never read).
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import YAML from "yaml";

const ACTION_FILE = /^action\.ya?ml$/;

/** Whether a path is an action metadata file (GitHub reads action.yml, then action.yaml). Pure. */
export const isActionFile = (path) => ACTION_FILE.test(basename(path));

/** One refusal of the loader, reported like any rule finding. */
function unsupported(file, line, message) {
  return { rule: "unsupported-yaml", file, line, message };
}

/** The only workflow file names the gate reads: GitHub documents *.yml and *.yaml. */
const WORKFLOW_NAME = /^[^/]+\.ya?ml$/;

/**
 * Every workflow file directly under `dir` (GitHub reads no subdirectory), sorted. Fails closed (fix
 * round 3 of OSS-CI-PUBLIC): any other entry, such as ZZ.YML, a README, a subdirectory or a symlink,
 * throws, because the gate would not read it and whether GitHub runs it is undocumented; a verifier's
 * ZZ.YML holding `uses: docker://alpine:3.20` passed the policy, actionlint and zizmor unread.
 */
export function listWorkflowFiles(dir) {
  const names = readdirSync(dir).sort();
  const stray = names.filter((name) => !WORKFLOW_NAME.test(name) || !lstatSync(join(dir, name)).isFile());
  if (stray.length > 0) {
    throw new Error(`${dir} holds ${stray.map((name) => JSON.stringify(name)).join(", ")}: every entry there must be a regular file named *.yml or *.yaml in lower case, which is all the workflow gate reads`);
  }
  return names.map((name) => join(dir, name));
}

/**
 * Parse one workflow's text. Returns `{ workflow, findings }`: `workflow` is null when the text
 * cannot be read safely, and then `findings` says why. `workflow.line(path)` is the 1-based line of
 * the node at a key path (for example ["jobs", "build", "steps", 0, "uses"]), or of its nearest
 * existing ancestor; `workflow.lines` is the raw text split into lines, for trailing comments.
 */
export function parseWorkflow(text, file) {
  return parseDocument(text, basename(file), "workflow");
}

/** Parse one action metadata file's text, named by `name` (its path from the repository root). */
export function parseAction(text, name) {
  return parseDocument(text, name, "action");
}

function parseDocument(text, name, kind) {
  const lineCounter = new YAML.LineCounter();
  const docs = YAML.parseAllDocuments(text, { lineCounter, uniqueKeys: true, merge: false, prettyErrors: false });
  const list = Array.isArray(docs) ? docs : [docs];
  if (list.length !== 1) {
    return { workflow: null, findings: [unsupported(name, 1, `expected exactly one YAML document, found ${list.length}`)] };
  }
  const doc = list[0];
  const lineAt = (offset) => (typeof offset === "number" ? lineCounter.linePos(offset).line : 1);
  const findings = [];
  for (const error of [...doc.errors, ...doc.warnings]) {
    findings.push(unsupported(name, lineAt(error.pos?.[0]), `YAML ${error.code}: ${error.message.split("\n")[0]}`));
  }
  YAML.visit(doc, {
    Alias(_, node) {
      findings.push(unsupported(name, lineAt(node.range?.[0]), `alias *${node.source}: one node at two places is refused`));
    },
    Node(_, node) {
      if (node.anchor) findings.push(unsupported(name, lineAt(node.range?.[0]), `anchor &${node.anchor} is refused`));
      if (node.tag && !/^tag:yaml\.org,2002:(str|map|seq|int|bool|null|float)$/.test(node.tag)) {
        findings.push(unsupported(name, lineAt(node.range?.[0]), `explicit tag ${node.tag} is refused`));
      }
    },
    Pair(_, pair) {
      if (YAML.isScalar(pair.key) && pair.key.value === "<<") {
        findings.push(unsupported(name, lineAt(pair.key.range?.[0]), "merge key << is refused"));
      }
    },
  });
  if (findings.length > 0) return { workflow: null, findings };
  const value = doc.toJS({ maxAliasCount: 0 });
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { workflow: null, findings: [unsupported(name, 1, `a${kind === "action" ? "n action" : " workflow"} is a mapping at the top level`)] };
  }
  if (kind === "workflow" && (!("on" in value) || !("jobs" in value) || value.jobs === null || typeof value.jobs !== "object")) {
    return { workflow: null, findings: [unsupported(name, 1, "a workflow needs `on:` and a `jobs:` mapping")] };
  }
  const runs = value.runs;
  if (kind === "action" && (!runs || typeof runs !== "object" || Array.isArray(runs) || typeof runs.using !== "string")) {
    return { workflow: null, findings: [unsupported(name, 1, "an action needs a `runs:` mapping with `using:`")] };
  }
  if (kind === "action" && runs.using === "composite" && !Array.isArray(runs.steps)) {
    return { workflow: null, findings: [unsupported(name, 1, "a composite action needs a `runs.steps` list")] };
  }
  const line = (path) => {
    for (let depth = path.length; depth > 0; depth -= 1) {
      const sub = path.slice(0, depth);
      const offset = keyOffset(doc, sub) ?? doc.getIn(sub, true)?.range?.[0];
      if (typeof offset === "number") return lineAt(offset);
    }
    return 1;
  };
  return { workflow: { kind, file: name, value, line, lines: text.split("\n") }, findings: [] };
}

/** The offset of the key of the pair at `path`, so a finding points at `uses:`, not its value. */
function keyOffset(doc, path) {
  const parent = path.length === 1 ? doc.contents : doc.getIn(path.slice(0, -1), true);
  const last = path[path.length - 1];
  if (!YAML.isMap(parent)) return undefined;
  const pair = parent.items.find((item) => YAML.isScalar(item.key) && item.key.value === last);
  return pair?.key?.range?.[0];
}

/** Read and parse a workflow file from disk. */
export function loadWorkflow(path) {
  return parseWorkflow(readFileSync(path, "utf8"), path);
}

/** Read and parse a workflow or an action metadata file; an action is named `name` (default: its path). */
export function loadDocument(path, name = path) {
  return isActionFile(path) ? parseAction(readFileSync(path, "utf8"), name) : loadWorkflow(path);
}

/** The workflow's trigger names, whatever form `on:` takes (a string, a list or a mapping). */
export function triggersOf(value) {
  const on = value.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (on && typeof on === "object") return Object.keys(on);
  return [];
}

/** `[name, job]` for every job. */
export function jobsOf(value) {
  return Object.entries(value.jobs ?? {}).filter(([, job]) => job && typeof job === "object");
}

/** `[index, step]` for every step of a job. */
export function stepsOf(job) {
  return Array.isArray(job.steps) ? job.steps.map((step, index) => [index, step ?? {}]) : [];
}

/**
 * Everything that holds steps, as `{ name, job, path }`: each job of a workflow (path ["jobs", name]),
 * or a composite action's `runs` (path ["runs"]; its steps are `runs.steps`). A step's key path is
 * `[...path, "steps", index, ...]` either way. Pure.
 */
export function containersOf(doc) {
  if (doc.kind === "action") {
    const runs = doc.value.runs;
    return runs?.using === "composite" ? [{ name: "(composite action)", job: { steps: runs.steps }, path: ["runs"] }] : [];
  }
  return jobsOf(doc.value).map(([name, job]) => ({ name, job, path: ["jobs", name] }));
}

/**
 * A reference to an action or reusable workflow in this repository, or null: `$/<path>` (GitHub's
 * self-repository syntax, resolved at the workflow's own commit) or `./<path>` (workspace-relative:
 * whatever the workspace holds when the step starts). Pure.
 */
export function localRef(ref) {
  const match = /^(\$\/|\.\/)(.*)$/.exec(String(ref));
  if (!match) return null;
  return { form: match[1] === "$/" ? "self" : "workspace", path: match[2].replace(/\/+$/, "") };
}

/** `[text, path]` for every string value in a parsed workflow (keys are not values), depth first. */
export function stringsOf(value, path = []) {
  if (typeof value === "string") return [[value, path]];
  if (Array.isArray(value)) return value.flatMap((item, index) => stringsOf(item, [...path, index]));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, item]) => stringsOf(item, [...path, key]));
  return [];
}
