#!/usr/bin/env node
/**
 * One GitHub Discussion per Omega Hub entry, in the "Hub" category: thumbs-up reactions on it are the
 * entry's likes, and its comments are the entry's discussion. Run by .github/workflows/hub-discussions.yml
 * on every push to dev that touches hub/, with only GITHUB_TOKEN (discussions: write).
 *
 *   node scripts/hub/ensure-discussions.mjs --repo future-agi/omega --category Hub \
 *     --site https://docs.futureagi.com/hub [--commit <sha>] [--dry-run] [--max 50]
 *
 * It builds the catalog with @omega/hub (plain ESM, no build needed), lists the category's discussions
 * (paginated), reads each body's marker `<!-- omega-hub:id=<id> -->`, and creates a discussion for
 * every entry without one. It never edits or deletes a discussion, creates at most --max per run, and
 * prints its plan under --dry-run. The mapping lives only in the marker, so nothing is written back to
 * the repository. The GitHub API cannot create a category: create "Hub" first (Announcement format).
 *
 * Exit codes: 0 done (or nothing to do); 1 an API call failed; 2 bad arguments or no such category.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildCatalog } from "../../packages/hub/src/index.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const API = "https://api.github.com/graphql";
export const MARKER = /<!-- omega-hub:id=([a-z][a-z0-9-]{2,39}) -->/;

/** The marker a discussion body carries. */
export const markerOf = (id) => `<!-- omega-hub:id=${id} -->`;

/** The title and body of an entry's discussion. */
export function discussionFor(entry, { repo, site, commit }) {
  const kind = { app: "App", agent: "Agent", team: "Team", skill: "Skill", plugin: "Plugin", mcp: "MCP server", workflow: "Workflow" }[entry.kind] ?? entry.kind;
  const body = [
    `**${entry.tagline}**`,
    "",
    `${kind} by @${entry.author.github}${entry.author.kind === "maintainer" ? " (maintainers)" : ""}.`,
    "",
    `- On the Hub: ${site.replace(/\/+$/, "")}/${entry.id}`,
    `- The code: https://github.com/${repo}/tree/${commit}/${entry.path}`,
    `- Run it with no key: \`omega hub add ${entry.id} && omega hub run ${entry.id}\``,
    "",
    "React 👍 to this post to like the entry; comments here are its discussion.",
    "",
    markerOf(entry.id)
  ].join("\n");
  return { title: `${entry.title} · hub/${entry.id}`, body };
}

async function graphql(fetchImpl, token, query, variables) {
  const response = await fetchImpl(API, {
    method: "POST",
    headers: { authorization: `bearer ${token}`, "content-type": "application/json", "user-agent": "omega-hub-discussions" },
    body: JSON.stringify({ query, variables })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.errors) throw new Error(`GitHub GraphQL ${response.status}: ${JSON.stringify(payload.errors ?? payload).slice(0, 300)}`);
  return payload.data;
}

const REPOSITORY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id discussionCategories(first: 100) { nodes { id name } } }
}`;
const DISCUSSIONS = `query($owner: String!, $name: String!, $category: ID!, $after: String) {
  repository(owner: $owner, name: $name) {
    discussions(first: 100, after: $after, categoryId: $category) { pageInfo { hasNextPage endCursor } nodes { number body } }
  }
}`;
const CREATE = `mutation($repository: ID!, $category: ID!, $title: String!, $body: String!) {
  createDiscussion(input: { repositoryId: $repository, categoryId: $category, title: $title, body: $body }) { discussion { number url } }
}`;

/**
 * Create the missing discussions. `options`: `{ catalog, repo, category, site, token, fetch, dryRun,
 * max, log }`. Returns `{ existing: [ids], created: [{ id, number }], planned: [ids] }`.
 */
export async function ensureDiscussions({ catalog, repo, category, site, token, fetch: fetchImpl = fetch, dryRun = false, max = 50, log = console.log }) {
  const [owner, name] = repo.split("/");
  const data = await graphql(fetchImpl, token, REPOSITORY, { owner, name });
  const found = data.repository.discussionCategories.nodes.find((node) => node.name.toLowerCase() === category.toLowerCase());
  if (!found) {
    const error = new Error(`${repo} has no Discussions category "${category}": create the ${category} category first (Announcement format); the API cannot create categories.`);
    error.code = "NO_CATEGORY";
    throw error;
  }
  const existing = new Set();
  let after = null;
  for (;;) {
    const page = (await graphql(fetchImpl, token, DISCUSSIONS, { owner, name, category: found.id, after })).repository.discussions;
    for (const node of page.nodes) {
      const match = MARKER.exec(node.body ?? "");
      if (match) existing.add(match[1]);
    }
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  const missing = catalog.entries.filter((entry) => !existing.has(entry.id));
  const planned = missing.slice(0, max).map((entry) => entry.id);
  const created = [];
  log(`${existing.size} entries already have a discussion; ${missing.length} do not${missing.length > max ? ` (creating the first ${max})` : ""}.`);
  for (const entry of missing.slice(0, max)) {
    const { title, body } = discussionFor(entry, { repo, site, commit: catalog.commit });
    if (dryRun) {
      log(`would create: ${title}`);
      continue;
    }
    const result = await graphql(fetchImpl, token, CREATE, { repository: data.repository.id, category: found.id, title, body });
    created.push({ id: entry.id, number: result.createDiscussion.discussion.number });
    log(`created #${result.createDiscussion.discussion.number}: ${title}`);
  }
  return { existing: [...existing].sort(), created, planned };
}

function parseArgs(argv) {
  const options = { repo: "", category: "Hub", site: "https://docs.futureagi.com/hub", commit: "", dryRun: false, max: 50 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (["--repo", "--category", "--site", "--commit", "--max"].includes(arg)) {
      const value = argv[++index];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      options[arg.slice(2)] = arg === "--max" ? Number(value) : value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(options.repo)) throw new Error("--repo takes <owner>/<name>");
  if (!Number.isInteger(options.max) || options.max < 1 || options.max > 50) throw new Error("--max takes 1 to 50");
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    console.error("GITHUB_TOKEN is not set.");
    return 2;
  }
  const commit = options.commit || process.env.GITHUB_SHA || execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const catalog = buildCatalog(ROOT, { commit, repo: options.repo });
  try {
    await ensureDiscussions({ ...options, catalog, token });
    return 0;
  } catch (error) {
    console.error(error.message);
    return error.code === "NO_CATEGORY" ? 2 : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main();
