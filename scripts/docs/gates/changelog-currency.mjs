/**
 * @module gates/changelog-currency
 *
 * A change to the public surface comes with a changelog entry (A4.10 `changelog-currency`, packet
 * G5; closes TR-02). The gate compares the surface at a base commit with the working tree:
 *
 *   sdk-export    the names in `PUBLIC_SDK_VALUE_EXPORTS` (packages/sdk/src/surface.ts);
 *   option-field  the public option types and their fields, the listed `.d.ts` members
 *                 (scripts/docs/options-types.json, kept current by docs:generated-check);
 *   cli-family    the CLI's command families (scripts/docs/cli-reference.report.json).
 *
 *   changelog-missing  a name was added or removed, and no line added to CHANGELOG.md since the base
 *                      names it (an SDK export by name, a field as `Type.field` or both words, a
 *                      family as `omega <family>`). Reported at the name in the watched file.
 *                      Key: `<watch>:<+|-><name>`.
 *
 * The base: `$OMEGA_DOCS_BASE_REF` if set, else `$GITHUB_BASE_REF` (a pull request's target, tried as
 * `origin/<ref>` and `<ref>`), taken as the merge base with HEAD. Neither set: HEAD itself, so a
 * local run checks the change you have not committed yet. A base that is not in the clone (CI's
 * default depth-1 checkout) is noted and nothing is checked; outside a git checkout likewise. Only
 * full runs check (the watched files are not pages, so `--paths` cannot select them).
 *
 * Warn-only, also under `--release`, until the owner makes it a repository-wide policy (A4.7, A4.14):
 * a finding is a warning in development and a note in a release run. Set BLOCKING to make it an
 * ordinary A4 gate (a warning that `--release` fails on). Nothing goes into baseline.json.
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readArrayExport } from "./_runner.mjs";

/** Advisory for now: flip to true to make a finding block `--release` like the other A4 gates. */
export const BLOCKING = false;
export const CHANGELOG = "CHANGELOG.md";
export const BASE_ENV = "OMEGA_DOCS_BASE_REF";

const parseJson = (text) => JSON.parse(text);
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const word = (text, name) => new RegExp(`(?<![\\w$-])${escape(name)}(?![\\w$-])`).test(text);

/** What the gate compares: `{ id, file, label, read(text) → names, named(text, name) }`. */
export const WATCHES = [
  {
    id: "sdk-export",
    file: "packages/sdk/src/surface.ts",
    label: "the SDK's public value exports (PUBLIC_SDK_VALUE_EXPORTS)",
    read: (text) => {
      const names = readArrayExport(text, "PUBLIC_SDK_VALUE_EXPORTS");
      if (!Array.isArray(names)) throw new Error("no `export const PUBLIC_SDK_VALUE_EXPORTS = [...]`");
      return names.map(String);
    },
    named: word
  },
  {
    id: "option-field",
    file: "scripts/docs/options-types.json",
    label: "the public option types and fields",
    read: (text) =>
      (parseJson(text).types ?? []).flatMap((type) => [type.id, ...(type.fields ?? []).map((field) => `${type.id}.${typeof field === "string" ? field : field.name}`)]),
    named: (text, name) => {
      const dot = name.indexOf(".");
      if (dot < 0) return word(text, name);
      return text.includes(name) || (word(text, name.slice(0, dot)) && word(text, name.slice(dot + 1)));
    }
  },
  {
    id: "cli-family",
    file: "scripts/docs/cli-reference.report.json",
    label: "the CLI's command families",
    read: (text) => (parseJson(text).families ?? []).map((entry) => entry.family).filter(Boolean),
    named: (text, name) => new RegExp(`\\bomega ${escape(name)}(?![\\w-])`).test(text)
  }
];

function git(root, args) {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { ok: result.status === 0, stdout: result.stdout ?? "" };
}

/** `{ ref, label }` to compare against, or `{ skip }` with the reason nothing can be compared. */
export function resolveBase(root, env = process.env) {
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  const real = (file) => {
    try {
      return realpathSync(file);
    } catch {
      return file;
    }
  };
  // A tree that is only a subdirectory of some other checkout (a fixture under a repository's
  // temp directory) is not a git checkout of its own.
  if (!top.ok || real(top.stdout.trim()) !== real(root)) return { skip: "not a git checkout" };
  const explicit = env[BASE_ENV];
  const target = explicit || env.GITHUB_BASE_REF || null;
  if (!target) {
    if (!git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).ok) return { skip: "the repository has no commit yet" };
    return { ref: "HEAD", label: "HEAD" };
  }
  for (const candidate of explicit ? [explicit] : [`origin/${target}`, target]) {
    if (!git(root, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]).ok) continue;
    const base = git(root, ["merge-base", "HEAD", candidate]);
    if (base.ok) return { ref: base.stdout.trim(), label: `the merge base with ${candidate}` };
  }
  return { skip: `${explicit ? BASE_ENV : "GITHUB_BASE_REF"}=${target} names no commit in this clone (a depth-1 CI checkout needs fetch-depth: 0)` };
}

const showAt = (root, ref, file) => {
  const shown = git(root, ["show", `${ref}:${file}`]);
  return shown.ok ? shown.stdout : null;
};

/** Lines of `now` not in `before`, counting repeats. */
export function addedLines(before, now) {
  const left = new Map();
  for (const line of (before ?? "").split("\n")) left.set(line, (left.get(line) ?? 0) + 1);
  const out = [];
  for (const line of (now ?? "").split("\n")) {
    const count = left.get(line) ?? 0;
    if (count > 0) left.set(line, count - 1);
    else out.push(line);
  }
  return out;
}

/** The surface changes since `base` that no added changelog line names: `[{ watch, sign, name, line }]`. */
export function missingEntries(context, base, notes) {
  const changelog = addedLines(showAt(context.root, base.ref, CHANGELOG), context.readText(CHANGELOG)).join("\n");
  const out = [];
  for (const watch of WATCHES) {
    const before = showAt(context.root, base.ref, watch.file);
    const now = context.readText(watch.file);
    if (before === null || now === null) {
      if (before !== null || now !== null) notes.push(`${watch.file} is missing ${before === null ? `at ${base.label}` : "from the working tree"}; not compared`);
      continue;
    }
    let old;
    let current;
    try {
      old = new Set(watch.read(before));
      current = new Set(watch.read(now));
    } catch (error) {
      notes.push(`${watch.file} could not be read (${error.message}); not compared`);
      continue;
    }
    const lines = now.split("\n");
    const lineOf = (name) => Math.max(0, lines.findIndex((line) => line.includes(JSON.stringify(name.split(".").at(-1))) || line.includes(name)));
    for (const name of [...current].filter((entry) => !old.has(entry)).sort()) {
      if (!watch.named(changelog, name)) out.push({ watch, sign: "+", name, line: lineOf(name) });
    }
    for (const name of [...old].filter((entry) => !current.has(entry)).sort()) {
      if (!watch.named(changelog, name)) out.push({ watch, sign: "-", name, line: 0 });
    }
  }
  return out;
}

export const gate = {
  name: "changelog-currency",
  description: "a change to the SDK exports, the public option fields or the CLI families comes with a CHANGELOG.md entry (warn-only)",
  check(context, report) {
    if (!context.full) return;
    const base = resolveBase(context.root);
    if (base.skip) {
      context.note?.(`changelog-currency: ${base.skip}; nothing compared`);
      return;
    }
    const notes = [];
    const missing = missingEntries(context, base, notes);
    for (const note of notes) context.note?.(`changelog-currency: ${note}`);
    const describe = (entry) => `\`${entry.name}\` was ${entry.sign === "+" ? "added to" : "removed from"} ${entry.watch.label} since ${base.label}`;
    if (context.release && !BLOCKING) {
      if (missing.length > 0) {
        context.note?.(`changelog-currency (warn-only until the owner decides, A4.14): ${missing.length} surface change(s) without a ${CHANGELOG} entry: ${missing.map(describe).join("; ")}`);
      }
      return;
    }
    for (const entry of missing) {
      report(entry.watch.file, entry.line, "changelog-missing", `${describe(entry)}, and no line added to ${CHANGELOG} names it; add an entry (help/changelog shows it)`, {
        key: `${entry.watch.id}:${entry.sign}${entry.name}`,
        severity: "warning"
      });
    }
  }
};
