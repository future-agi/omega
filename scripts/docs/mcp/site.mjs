/**
 * @module docs-mcp/site
 *
 * Where the built docs site is, which commit it was built from, and how to (re)build it.
 *
 * The site directory is, in order: `--site <dir>`, `$OMEGA_DOCS_SITE`, `<repo>/.omega/docs-site`
 * (gitignored). The server never builds during `initialize` (a client's start-up timeout would
 * kill it): when the site is missing, or was built from another commit than the checkout's HEAD,
 * each tool answers with an error naming `node scripts/docs/mcp/server.mjs build`. With
 * `--auto-build` the first tool call builds instead, then answers.
 *
 * The site's doc-version is read from, in order:
 *   1. `api/pages.json` (the static JSON API, when the build emits one): its `doc-version` field;
 *   2. `omega-docs-mcp.json`, the stamp `build` below writes next to the site's files;
 *   3. the `doc-version` in the frontmatter of the home page's Markdown twin (`index.md`).
 * A site with none of them has no doc-version and counts as stale: rebuild it with
 * `server.mjs build`.
 *
 * `build` runs `docs/public-docs/site/build.mjs` into a sibling temporary directory, writes the
 * stamp and `api/mcp-tools.json` there, and only then swaps it into place, so a server reading
 * the site never sees a half-written one. It refuses a target the site builder would refuse
 * (the repository, the docs tree, a non-empty directory that is not a previous build).
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const builderOf = (repoRoot) => path.join(repoRoot, "docs", "public-docs", "site", "build.mjs");
export const STAMP = "omega-docs-mcp.json";
export const TOOLS_FILE = "api/mcp-tools.json";
export const BUILD_COMMAND = "node scripts/docs/mcp/server.mjs build";

/** The site directory for these options (absolute). */
export function siteDir({ site, env = process.env, repoRoot = REPO_ROOT } = {}) {
  if (site) return path.resolve(site);
  if (env.OMEGA_DOCS_SITE) return path.resolve(env.OMEGA_DOCS_SITE);
  return path.join(repoRoot, ".omega", "docs-site");
}

/** The checkout's HEAD commit, or "unknown" outside a git checkout. */
export function headCommit(repoRoot = REPO_ROOT) {
  const run = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8", timeout: 10_000 });
  const sha = run.status === 0 ? run.stdout.trim() : "";
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : "unknown";
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * What the site says about its own build: `{ docVersion, baseUrl, repoPublic, builtAt, from }`,
 * or null when it records no doc-version.
 */
export function readStamp(dir) {
  const apiFile = path.join(dir, "api", "pages.json");
  const api = readJson(apiFile);
  const stamp = readJson(path.join(dir, STAMP));
  if (api && typeof api["doc-version"] === "string" && api["doc-version"] !== "") {
    // The JSON API's documented shape (docs/public-docs/site/emit/_shapes.mjs): { "doc-version", site: { baseUrl, repoUrl, repoPublic, ... }, pages }
    const info = api.site ?? {};
    return {
      docVersion: api["doc-version"],
      baseUrl: info.baseUrl ?? stamp?.baseUrl ?? "",
      repoPublic: Boolean(info.repoPublic ?? stamp?.repoPublic),
      repoUrl: info.repoUrl ?? stamp?.repoUrl ?? null,
      builtAt: stamp?.builtAt ?? statSync(apiFile).mtime.toISOString(),
      from: "api/pages.json"
    };
  }
  if (stamp && typeof stamp["doc-version"] === "string") {
    return { docVersion: stamp["doc-version"], baseUrl: stamp.baseUrl ?? "", repoPublic: Boolean(stamp.repoPublic), repoUrl: stamp.repoUrl ?? null, builtAt: stamp.builtAt ?? null, from: STAMP };
  }
  const twin = twinFrontmatter(path.join(dir, "index.md"));
  if (twin?.["doc-version"]) {
    const canonical = twin.canonical ?? "";
    const baseUrl = canonical.endsWith("/index.html") ? canonical.slice(0, -"/index.html".length) : "";
    let builtAt = null;
    try {
      builtAt = statSync(path.join(dir, "index.md")).mtime.toISOString();
    } catch {
      builtAt = null;
    }
    return { docVersion: twin["doc-version"], baseUrl, repoPublic: false, repoUrl: null, builtAt, from: "index.md" };
  }
  return null;
}

/** The string fields of a Markdown twin's YAML frontmatter (`key: "value"` lines), or null. */
export function twinFrontmatter(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const block = /^---\n([\s\S]*?)\n---\n/.exec(text.replace(/\r\n/g, "\n"));
  if (!block) return null;
  const values = {};
  for (const line of block[1].split("\n")) {
    const pair = /^([\w-]+):\s*"((?:[^"\\]|\\.)*)"\s*$/.exec(line);
    if (pair) values[pair[1]] = JSON.parse(`"${pair[2]}"`);
  }
  return values;
}

/**
 * The state of the site: `{ dir, exists, stamp, head, fresh, problem }`. `problem` is the
 * sentence a tool answers with when the site cannot be used, naming the build command.
 */
export function inspectSite(dir, repoRoot = REPO_ROOT) {
  const exists = existsSync(path.join(dir, "search", "meta.js"));
  const head = headCommit(repoRoot);
  const stamp = exists ? readStamp(dir) : null;
  let problem = null;
  if (!exists) problem = `The docs site has not been built at ${dir}. Run \`${BUILD_COMMAND}\` from the Omega checkout (about 2 seconds), then call this tool again.`;
  else if (!stamp) problem = `The docs site at ${dir} records no doc-version, so it cannot be matched to this checkout. Rebuild it with \`${BUILD_COMMAND}\`.`;
  else if (stamp.docVersion !== head) problem = `The docs site at ${dir} was built from ${stamp.docVersion.slice(0, 12)}, but the checkout is at ${head.slice(0, 12)}. Rebuild it with \`${BUILD_COMMAND}\`.`;
  return { dir, exists, stamp, head, fresh: problem === null, problem };
}

function isPreviousBuild(dir) {
  return existsSync(path.join(dir, ".nojekyll"));
}

/** Refuse a target the site builder would refuse, before anything is renamed or deleted. */
async function assertTarget(dir, repoRoot) {
  const { assertDisposableOutput } = await import(pathToFileURL(path.join(repoRoot, "docs", "public-docs", "site", "lib", "output-dir.mjs")).href);
  assertDisposableOutput(dir, repoRoot, path.join(repoRoot, "docs", "public-docs"));
  if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`refusing to build the docs site into ${dir}: it is a file`);
}

function swapInto(built, dir) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const old = `${dir}.old-${process.pid}-${attempt}`;
    let moved = false;
    try {
      if (existsSync(dir)) {
        if (!isPreviousBuild(dir)) throw new Error(`refusing to replace ${dir}: it is not a previous docs build (no .nojekyll)`);
        renameSync(dir, old);
        moved = true;
      }
      renameSync(built, dir);
      if (moved) rmSync(old, { recursive: true, force: true });
      return;
    } catch (error) {
      if (moved && !existsSync(dir)) renameSync(old, dir);
      if (attempt === 2 || !["ENOTEMPTY", "EEXIST", "ENOENT"].includes(error.code)) throw error;
    }
  }
}

/**
 * Build the site into `dir` and stamp it. Output of the site builder goes to `log` (stderr by
 * default, so it never reaches an MCP client's stdout). Returns the stamp written.
 *
 * @param {{ dir: string, repoRoot?: string, baseUrl?: string, repoRef?: string, repoPublic?: boolean,
 *   manifest?: () => Promise<object>, log?: (text: string) => void }} options
 */
export async function buildSite({ dir, repoRoot = REPO_ROOT, baseUrl = "", repoRef, repoPublic = false, manifest, log = (text) => process.stderr.write(text) }) {
  const target = path.resolve(dir);
  await assertTarget(target, repoRoot);
  mkdirSync(path.dirname(target), { recursive: true });
  const head = headCommit(repoRoot);
  const ref = repoRef ?? (head === "unknown" ? undefined : head);
  const building = `${target}.building-${process.pid}-${randomUUID()}`;
  // `--repo-public` is passed on only to a builder that knows the flag, so an older builder still builds.
  const knowsRepoPublic = repoPublic && readFileSync(path.join(path.dirname(builderOf(repoRoot)), "cli.mjs"), "utf8").includes("--repo-public");
  const args = [
    builderOf(repoRoot),
    "--out",
    building,
    ...(baseUrl ? ["--base-url", baseUrl] : []),
    ...(ref ? ["--repo-ref", ref] : []),
    ...(knowsRepoPublic ? ["--repo-public"] : [])
  ];
  const run = spawnSync(process.execPath, args, { cwd: repoRoot, encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 });
  log(`${run.stdout ?? ""}${run.stderr ?? ""}`);
  if (run.status !== 0) {
    rmSync(building, { recursive: true, force: true });
    throw new Error(`the docs site build failed (exit ${run.status ?? run.signal}); see the output above`);
  }
  const stamp = {
    "doc-version": head,
    builtAt: new Date().toISOString(),
    baseUrl: baseUrl.replace(/\/+$/, ""),
    repoRef: ref ?? "dev",
    repoPublic,
    builder: "scripts/docs/mcp/server.mjs build"
  };
  writeFileSync(path.join(building, STAMP), `${JSON.stringify(stamp, null, 2)}\n`);
  if (manifest) {
    mkdirSync(path.join(building, "api"), { recursive: true });
    writeFileSync(path.join(building, ...TOOLS_FILE.split("/")), `${JSON.stringify(await manifest(), null, 2)}\n`);
  }
  swapInto(building, target);
  return stamp;
}
