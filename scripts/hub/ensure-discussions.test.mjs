// The Discussions script against a fake GitHub GraphQL API: it creates one discussion per entry with
// the marker, is idempotent, follows pagination, and stops when the category is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { discussionFor, ensureDiscussions, markerOf } from "./ensure-discussions.mjs";

const entry = (id, kind = "app") => ({ id, title: `Title of ${id}`, tagline: `What ${id} does, in one sentence.`, kind, path: `hub/${id}`, author: { github: "future-agi", kind: "maintainer" } });
const CATALOG = { commit: "a".repeat(40), entries: [entry("cafe-chat-page"), entry("omega-coding-skills", "skill")] };
const OPTIONS = { repo: "future-agi/omega", category: "Hub", site: "https://docs.futureagi.com/hub", token: "test-token", log: () => {} };

/** A fake GitHub: categories, pages of discussions, and createDiscussion calls recorded. */
function fakeGithub({ categories = [{ id: "C1", name: "Hub" }], pages = [[]] } = {}) {
  const created = [];
  const seenAuth = new Set();
  const fetchImpl = async (url, init) => {
    assert.equal(url, "https://api.github.com/graphql");
    seenAuth.add(init.headers.authorization);
    const { query, variables } = JSON.parse(init.body);
    let data;
    if (query.includes("discussionCategories")) data = { repository: { id: "R1", discussionCategories: { nodes: categories } } };
    else if (query.includes("createDiscussion")) {
      created.push(variables);
      data = { createDiscussion: { discussion: { number: 100 + created.length, url: "https://github.com/x" } } };
    } else {
      const index = variables.after === null ? 0 : Number(variables.after);
      data = { repository: { discussions: { pageInfo: { hasNextPage: index + 1 < pages.length, endCursor: String(index + 1) }, nodes: pages[index] } } };
    }
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, created, seenAuth };
}

test("creates a discussion per entry, with the marker, the links and the like instruction", async () => {
  const github = fakeGithub();
  const result = await ensureDiscussions({ ...OPTIONS, catalog: CATALOG, fetch: github.fetchImpl });
  assert.deepEqual(result.created.map((item) => item.id), ["cafe-chat-page", "omega-coding-skills"]);
  const [first] = github.created;
  assert.equal(first.title, "Title of cafe-chat-page · hub/cafe-chat-page");
  assert.equal(first.repository, "R1");
  assert.equal(first.category, "C1");
  assert.match(first.body, /<!-- omega-hub:id=cafe-chat-page -->$/);
  assert.match(first.body, /https:\/\/docs\.futureagi\.com\/hub\/cafe-chat-page/);
  assert.match(first.body, new RegExp(`https://github.com/future-agi/omega/tree/${"a".repeat(40)}/hub/cafe-chat-page`));
  assert.match(first.body, /React 👍 to this post to like the entry/);
  assert.deepEqual([...github.seenAuth], ["bearer test-token"]);
});

test("a second run creates nothing: the markers already exist, across pages", async () => {
  const github = fakeGithub({ pages: [[{ number: 1, body: `x\n${markerOf("cafe-chat-page")}` }], [{ number: 2, body: markerOf("omega-coding-skills") }]] });
  const result = await ensureDiscussions({ ...OPTIONS, catalog: CATALOG, fetch: github.fetchImpl });
  assert.deepEqual(result.existing, ["cafe-chat-page", "omega-coding-skills"]);
  assert.deepEqual(github.created, []);
});

test("--dry-run plans and creates nothing; --max caps a run", async () => {
  const github = fakeGithub();
  const result = await ensureDiscussions({ ...OPTIONS, catalog: CATALOG, fetch: github.fetchImpl, dryRun: true, max: 1 });
  assert.deepEqual(result.planned, ["cafe-chat-page"]);
  assert.deepEqual(github.created, []);
});

test("a missing category stops the run with what to do", async () => {
  const github = fakeGithub({ categories: [{ id: "C2", name: "Q&A" }] });
  await assert.rejects(ensureDiscussions({ ...OPTIONS, catalog: CATALOG, fetch: github.fetchImpl }), /create the Hub category first/);
});

test("discussionFor names the kind and the author", () => {
  const { body } = discussionFor(entry("x-skill", "skill"), { repo: "future-agi/omega", site: "https://docs.futureagi.com/hub/", commit: "b".repeat(40) });
  assert.match(body, /^\*\*What x-skill does, in one sentence\.\*\*\n\nSkill by @future-agi \(maintainers\)\./);
  assert.match(body, /hub\/x-skill\n/);
});
