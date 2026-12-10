/**
 * @module emit/_agent
 *
 * What the agent-facing outputs (the Markdown twins, the llms files, OMEGA-RULES.md, the
 * JSON API and the discovery files) say about one build and about each page, computed
 * once per build so every output says the same thing. A helper the emitters share; the
 * leading `_` keeps it out of the emitter registry.
 *
 *   docVersion   the commit the site was built from: `config.docVersion` when the build sets one,
 *                else `git rev-parse HEAD` when the repository root is a git checkout's top
 *                level (as emit/build-info.mjs reads it for the page footer), else `--repo-ref`. Uncommitted changes
 *                are not marked: the version names the commit the tree started from.
 *   prerelease   true while the root package.json is `"private": true`, its version is 0.x
 *                or a pre-release, or there is no package.json. It decides whether the outputs
 *                say "Omega is pre-release"; nobody types that claim per page.
 *   meta(page)   the line-2 page metadata, normalised: type, status, evidence, requires,
 *                appliesTo (a list, from `applies-to=a,b`), vendor, backedBy.
 *   canonical    the URL a reader cites for a page: absolute under an absolute `--base-url`,
 *                otherwise a site path from the root (`/guides/agents.html`, or `/omega/…`).
 *   sections     the top-level tabs of NAV, each with its pages in sidebar order; without
 *                tabs (NAV groups with no `tab` key), each sidebar group is a section.
 *                Retired pages (`status=retired`) are in no section, only in `retired`; stub
 *                pages (`status=stub`) are in no section either, so no llms file lists them.
 *   keyless      the quickstart's first `verified-by` shell command: the no-key route.
 *   evidence()   the `--evidence <file>` results (a CI run's `[{ file, runner, pass }]`, or
 *                `{ results: [...] }`): `for(example)` says whether the example's test passed in
 *                that run. Without the flag every example is "no-evidence-file"; a flag naming
 *                a file that cannot be read fails the build.
 *   record       sizes of the files written, with caps; over a cap is a warning on stderr
 *                (the `llms-contract` docs gate is what blocks), and every size lands in
 *                `result.agentOutputs`, which docs-quality.json reports.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { slugify } from "../lib/slug.mjs";
import { tabsOf } from "../shell/_nav.mjs";
import { pageMeta, scanSource, toLines } from "./_source.mjs";
import { encodePath, isAbsoluteBase } from "./_urls.mjs";

const contexts = new WeakMap();

/** The pages of a sidebar group's items, nested groups folded in, in sidebar order. */
export function groupPages(items) {
  return items.flatMap((item) => (item.items ? groupPages(item.items) : [item.page]));
}

/** The commit HEAD names, or null when `repoRoot` is not the top level of a git checkout. */
export function gitHead(repoRoot) {
  const run = (args) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  try {
    if (realpathSync(run(["rev-parse", "--show-toplevel"])) !== realpathSync(repoRoot)) return null;
    const head = run(["rev-parse", "HEAD"]);
    return /^[0-9a-f]{40,64}$/.test(head) ? head : null;
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** Whether the repository at `repoRoot` is unreleased (see the module comment). */
export function isPrerelease(repoRoot) {
  const pkg = readJson(path.join(repoRoot, "package.json"));
  if (!pkg) return true;
  return pkg.private === true || /^0\.|-/.test(String(pkg.version ?? "0.0.0"));
}

/** A site path from the root: `guides/agents.html` -> `/guides/agents.html`, `/omega/…`, or absolute. */
export function sitePath(target, baseUrl = "") {
  return baseUrl ? `${baseUrl}/${encodePath(target)}` : `/${encodePath(target)}`;
}

const listOf = (value) =>
  typeof value === "string" && value !== ""
    ? value
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean)
    : [];
const textOf = (value) => (typeof value === "string" && value !== "" ? value : null);

/** The first shell command under a `verified-by` marker on a page, or null. */
function firstVerifiedCommand(page) {
  const scan = scanSource(page.markdown);
  for (const fence of scan.fences) {
    if (!fence.markers.some((marker) => marker.kind === "verified-by")) continue;
    if (!["bash", "sh", "shell", "zsh", "console"].includes(fence.language) || fence.close === null) continue;
    const command = scan.lines
      .slice(fence.open + 1, fence.close)
      .map((line) => line.trim().replace(/^\$\s+/, ""))
      .find((line) => line !== "" && !line.startsWith("#"));
    if (command) return command;
  }
  return null;
}

function createContext(site) {
  const { config, repoRoot, groups, sequence, result } = site;
  const baseUrl = config.baseUrl ?? "";
  const metas = new Map();
  const meta = (page) => {
    if (!metas.has(page)) {
      const raw = pageMeta(toLines(page.markdown));
      metas.set(page, {
        type: textOf(raw.type),
        status: textOf(raw.status),
        evidence: textOf(raw.evidence),
        requires: textOf(raw.requires),
        appliesTo: listOf(raw["applies-to"]),
        vendor: textOf(raw.vendor),
        backedBy: textOf(raw["backed-by"])
      });
    }
    return metas.get(page);
  };
  const retired = (page) => meta(page).status === "retired";
  const stub = (page) => meta(page).status === "stub";

  const tabs = tabsOf(groups);
  const raw = tabs.length > 0 ? tabs.map((tab) => ({ title: tab.title, groups: tab.groups })) : groups.map((group) => ({ title: group.title, groups: [group] }));
  const reserved = new Set(["full", "small", "map", "omega"]);
  const used = new Set();
  const sections = raw.map(({ title, groups: sectionGroups }) => {
    let slug = slugify(title) || "section";
    if (reserved.has(slug) || slug.startsWith("full-")) slug = `${slug}-tab`;
    while (used.has(slug)) slug = `${slug}-2`;
    used.add(slug);
    const parts = sectionGroups.map((group) => ({ title: group.title, pages: groupPages(group.items).filter((page) => !retired(page)) }));
    // A stub is still being written: it stays out of the llms files, which list `written` pages only.
    const written = parts.map((part) => ({ title: part.title, pages: part.pages.filter((page) => !stub(page)) }));
    return { title, slug, groups: written.filter((part) => part.pages.length > 0), pages: written.flatMap((part) => part.pages), placed: parts };
  });
  const placement = new Map();
  for (const section of sections) for (const group of section.placed) for (const page of group.pages) placement.set(page.slug, { tab: section.title, group: group.title });

  const bySlug = new Map(sequence.map((page) => [page.slug, page]));
  const findPage = (...slugs) => slugs.map((slug) => bySlug.get(slug)).find(Boolean) ?? null;
  const quickstart = findPage("get-started/quickstart", "quickstart");
  const keylessCommand = quickstart ? firstVerifiedCommand(quickstart) : null;

  result.agentOutputs ??= { files: {}, warnings: [] };
  const record = (file, text, cap = null) => {
    const bytes = Buffer.byteLength(text, "utf8");
    result.agentOutputs.files[file] = cap === null ? { bytes } : { bytes, cap };
    if (cap !== null && bytes > cap) warn(`${file} is ${bytes} bytes, over its ${cap}-byte cap`);
    return bytes;
  };
  const warn = (message) => {
    result.agentOutputs.warnings.push(message);
    process.stderr.write(`docs site: ${message}\n`);
  };

  let evidence = null;
  const loadEvidence = () => {
    if (evidence) return evidence;
    if (!config.evidence) return (evidence = { given: null, for: () => ({ status: "no-evidence-file", runner: null }) });
    let data = config.evidence;
    const file = typeof data === "string" ? data : null;
    if (file) {
      try {
        data = JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        throw new Error(`--evidence ${file}: ${error.message}`);
      }
    }
    const results = Array.isArray(data) ? data : Array.isArray(data?.results) ? data.results : null;
    if (!results) throw new Error(`--evidence ${file ?? "(object)"}: expected docs-evidence.json ({ results: [{ file, runner, pass }] }) or a runner's results array`);
    const relative = file ? path.relative(repoRoot, file).split(path.sep).join("/") : "(given in the build options)";
    evidence = {
      given: file && relative.startsWith("..") ? path.basename(file) : relative,
      for: ({ path: file, test }) => {
        const hit = results.find((row) => typeof row?.file === "string" && (row.file === test || row.file === file || file.startsWith(`${row.file.replace(/\/+$/, "")}/`)));
        return hit ? { status: hit.pass === true ? "passed" : "failed", runner: typeof hit.runner === "string" ? hit.runner : null } : { status: "not-run", runner: null };
      }
    };
    return evidence;
  };

  return {
    evidence: loadEvidence,
    docVersion: (typeof config.docVersion === "string" && config.docVersion) || gitHead(repoRoot) || config.repoRef,
    prerelease: isPrerelease(repoRoot),
    repoPublic: config.repoPublic === true,
    absolute: isAbsoluteBase(baseUrl),
    meta,
    retired,
    stub,
    canonical: (page) => sitePath(`${page.slug}.html`, baseUrl),
    sections,
    retiredPages: sequence.filter(retired),
    placement: (page) => placement.get(page.slug) ?? { tab: null, group: null },
    findPage,
    keyless: keylessCommand ? { command: keylessCommand, page: quickstart } : null,
    record,
    warn
  };
}

/** The agent context of one build (cached per build). */
export function agentContext(site) {
  if (!contexts.has(site)) contexts.set(site, createContext(site));
  return contexts.get(site);
}

/** `[how-to] [evidence: ci] [requires: hosted] [applies-to: sdk, cli]`: the tags a page has, or "". */
export function pageTags(meta) {
  const tags = [];
  if (meta.type) tags.push(`[${meta.type}]`);
  if (meta.evidence) tags.push(`[evidence: ${meta.evidence}]`);
  if (meta.requires) tags.push(`[requires: ${meta.requires}]`);
  if (meta.appliesTo.length > 0) tags.push(`[applies-to: ${meta.appliesTo.join(", ")}]`);
  return tags.join(" ");
}

/** Inline code for any text: a backtick run longer than any inside it. */
export function inlineCode(text) {
  const longest = Math.max(0, ...[...String(text).matchAll(/`+/g)].map((match) => match[0].length));
  const ticks = "`".repeat(longest + 1);
  return /^`|`$/.test(text) ? `${ticks} ${text} ${ticks}` : `${ticks}${text}${ticks}`;
}
