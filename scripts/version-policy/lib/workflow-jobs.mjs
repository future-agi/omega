/**
 * Read GitHub Actions workflow files the way scripts/check-ci-workflows.test.mjs does: by
 * indentation, without a YAML dependency. Enough to answer "does job J of workflow W run on runner
 * R, with Node or Python version V, and does it gate merges", and to run one step's script the way
 * a runner would (`workflowStep`, `expandExpressions`), which the version-policy tests do.
 *
 * A job is a two-space-indented key under `jobs:`; its text runs to the next two-space key. A step
 * is a `      - name:` item of the job; its `env:` keys and its `run: |` block are read as written.
 */

import { readFileSync } from "node:fs";
import path from "node:path";

/** Map jobName -> job text, for the `jobs:` block of a workflow's text. */
export function workflowJobs(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => line === "jobs:");
  const jobs = new Map();
  if (start === -1) return jobs;
  let name = null;
  let body = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const key = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (key) {
      if (name) jobs.set(name, body.join("\n"));
      name = key[1];
      body = [line];
    } else if (name) body.push(line);
  }
  if (name) jobs.set(name, body.join("\n"));
  return jobs;
}

/** The facts a support-matrix row can claim about a job. */
export function jobFacts(jobText) {
  const runsOn = /^ {4}runs-on:\s*(\S+)\s*$/m.exec(jobText)?.[1] ?? null;
  const continueOnError = /^ {4}continue-on-error:\s*true\s*$/m.test(jobText);
  const nodeVersions = new Set();
  // A setup-node version: `22`, `"22"`, or a range whose first word is the line, as C3b's `"22 >=22.15.0"` (port 4b).
  for (const match of jobText.matchAll(/node-version:\s*["']?([0-9.x]+)(?:\s+[^"'\n]*)?["']?\s*$/gm)) nodeVersions.add(match[1]);
  const matrixNode = /node(?:-version)?:\s*\[([^\]]*)\]/.exec(jobText);
  if (matrixNode) for (const version of matrixNode[1].split(",")) nodeVersions.add(version.trim().replace(/["']/g, ""));
  const pythonVersions = new Set();
  const block = /python-version:\s*\|\s*\n((?:\s{12,}\S.*\n?)+)/.exec(jobText);
  if (block) for (const line of block[1].split("\n")) if (line.trim()) pythonVersions.add(line.trim().replace(/["']/g, ""));
  for (const match of jobText.matchAll(/python-version:\s*["']([0-9.]+)["']\s*$/gm)) pythonVersions.add(match[1]);
  return { runsOn, continueOnError, nodeVersions, pythonVersions };
}

/** Read and index every workflow a matrix names; Map workflowPath -> Map job -> facts. */
export function readWorkflows(root, workflowPaths) {
  const result = new Map();
  for (const workflow of new Set(workflowPaths)) {
    let text;
    try {
      text = readFileSync(path.join(root, workflow), "utf8");
    } catch {
      result.set(workflow, null);
      continue;
    }
    const jobs = new Map();
    for (const [name, body] of workflowJobs(text)) jobs.set(name, jobFacts(body));
    result.set(workflow, jobs);
  }
  return result;
}

/** One step of a job by its name: { env: Map name -> raw value, run: script text }, or null. */
export function workflowStep(jobText, name) {
  const lines = jobText.split("\n");
  const start = lines.findIndex((line) => line === `      - name: ${name}`);
  if (start === -1) return null;
  const end = lines.findIndex((line, index) => index > start && /^ {6}- /.test(line));
  const step = lines.slice(start + 1, end === -1 ? undefined : end);
  const env = new Map();
  const envAt = step.findIndex((line) => line === "        env:");
  if (envAt !== -1) {
    for (const line of step.slice(envAt + 1)) {
      const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/.exec(line);
      if (!entry) break;
      env.set(entry[1], entry[2]);
    }
  }
  const runAt = step.findIndex((line) => /^ {8}run:/.test(line));
  let run = null;
  if (runAt !== -1) {
    const inline = /^ {8}run:\s*(.*)$/.exec(step[runAt])[1];
    if (inline !== "|") run = inline;
    else {
      const block = [];
      for (const line of step.slice(runAt + 1)) {
        if (line.trim() !== "" && !/^ {10}/.test(line)) break;
        block.push(line.slice(10));
      }
      run = `${block.join("\n").trimEnd()}\n`;
    }
  }
  return { env, run };
}

/**
 * Evaluate a GitHub Actions expression (the inside of `${{ }}`) against `context`, a plain object
 * (`{ github: { event_name, ref, ... } }`): dotted context paths, '...' strings, `==`, `!=`, `!`,
 * `&&` and `||` with GitHub's semantics (`a && b` is b when a is truthy, else a; `a || b` is a when
 * a is truthy, else b; a missing property is null). Enough for the expressions the workflows use.
 */
export function evaluateExpression(expression, context) {
  const tokens = expression.match(/'(?:[^']|'')*'|==|!=|&&|\|\||!|[A-Za-z_][\w.-]*|\S/g) ?? [];
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];
  const truthy = (value) => value !== null && value !== undefined && value !== false && value !== "" && value !== 0;
  const primary = () => {
    const token = take();
    if (token === undefined) throw new Error(`incomplete expression: ${expression}`);
    if (token === "!") return !truthy(primary());
    if (token.startsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (!/^[A-Za-z_]/.test(token)) throw new Error(`unsupported token ${JSON.stringify(token)} in: ${expression}`);
    return token.split(".").reduce((value, key) => (value === null || value === undefined ? null : value[key] ?? null), context);
  };
  const comparison = () => {
    let left = primary();
    while (peek() === "==" || peek() === "!=") {
      const operator = take();
      const right = primary();
      left = operator === "==" ? left === right : left !== right;
    }
    return left;
  };
  const conjunction = () => {
    let left = comparison();
    while (peek() === "&&") {
      take();
      const right = comparison();
      left = truthy(left) ? right : left;
    }
    return left;
  };
  const disjunction = () => {
    let left = conjunction();
    while (peek() === "||") {
      take();
      const right = conjunction();
      left = truthy(left) ? left : right;
    }
    return left;
  };
  const value = disjunction();
  if (index !== tokens.length) throw new Error(`unexpected ${JSON.stringify(peek())} in: ${expression}`);
  return value;
}

/** A workflow value with every `${{ ... }}` replaced by its value as a string (null as ""). */
export function expandExpressions(text, context) {
  return text.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, expression) => {
    const value = evaluateExpression(expression, context);
    return value === null || value === undefined ? "" : String(value);
  });
}
