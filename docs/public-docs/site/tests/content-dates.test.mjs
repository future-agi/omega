/**
 * Content dates (packet B10, spec A4.6 item 9, A4-CR3.7): `page.lastChanged` from one git
 * pass, the sitemap's `<lastmod>`, and the rules for uncommitted sources, moves, generated
 * pages and shallow clones. Most tests turn the builder fixture into a git repository with
 * commits at fixed dates, so every expected date is exact.
 *
 *   node --test docs/public-docs/site/build.test.mjs   (runs every tests/*.test.mjs)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { addDays, contentDate, generatorInputs, pageInputs, parseLog, parseStatus, utcDay } from "../emit/_content-dates.mjs";
import { scanSource } from "../emit/_source.mjs";
import { BUILD, build, FENCE, makeFixture, read } from "./_fixture.mjs";

const ABSOLUTE = "https://docs.example.com/omega";
const D1 = "2026-03-01T10:00:00Z";
const D2 = "2026-05-02T23:30:00-07:00"; // 2026-05-03 in UTC: dates are UTC days
const D3 = "2026-07-04T12:00:00Z";
const INCLUDED = "examples/cookbook/01-hello/index.mjs";

/** Run git in `root` with a fixed identity and date, isolated from the host's git config. */
function git(root, args, date = D1) {
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_AUTHOR_NAME: "Docs Test",
    GIT_AUTHOR_EMAIL: "docs@example.com",
    GIT_COMMITTER_NAME: "Docs Test",
    GIT_COMMITTER_EMAIL: "docs@example.com",
    GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_DATE: date
  };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[name];
  const result = spawnSync("git", ["-C", root, "-c", "commit.gpgsign=false", ...args], { encoding: "utf8", env });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function commitAll(root, date, message = "change") {
  git(root, ["add", "-A"], date);
  git(root, ["commit", "-q", "-m", message], date);
}

/** A builder fixture that is a git repository, everything committed at `date`. */
async function gitFixture(t, overrides = {}, date = D1) {
  const fixture = await makeFixture(t, { ".gitignore": "_site/\n", ...overrides });
  git(fixture.root, ["init", "-q", "-b", "main"]);
  commitAll(fixture.root, date, "initial");
  return fixture;
}

const bySlug = (result) => new Map(result.pages.map((page) => [page.slug, page]));

/**
 * A clean CI evidence file (G6, lib/evidence.mjs) for the fixture's HEAD in which every test file
 * passed. A --release build also refuses Tested chips without passing results (A4.6 item 10), so the
 * release builds here carry one: the only refusal left is the one this file tests.
 */
async function passingEvidence(t, root) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "omega-docs-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tests = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"])
    .split("\n")
    .filter((file) => /\.test\.(?:mjs|ts)$/.test(file));
  const file = path.join(directory, "docs-evidence.json");
  const sha = git(root, ["rev-parse", "HEAD"]).trim();
  const results = tests.map((test) => ({ file: test, runner: "docs:cookbooks", pass: true }));
  await writeFile(file, JSON.stringify({ schema: "omega-docs-evidence/1", sha, dirty: false, ci: true, runners: {}, results }));
  return file;
}

/** `<loc>` → `<lastmod>` (or null) for every `<url>` of a sitemap. */
async function lastmods(out) {
  const sitemap = await readFile(path.join(out, "sitemap.xml"), "utf8");
  return new Map([...sitemap.matchAll(/<url><loc>([^<]+)<\/loc>(?:<lastmod>([^<]+)<\/lastmod>)?<\/url>/g)].map((match) => [match[1], match[2] ?? null]));
}

/**
 * The footer, the twin and the sitemap say the same date. The footer and twin fields belong
 * to other packets (B7, B8): each is checked whenever the built page carries it.
 */
async function assertOutputsAgree(t, fixture, result) {
  const sitemap = await lastmods(fixture.out);
  let footers = 0;
  let twins = 0;
  for (const page of result.sequence) {
    assert.equal(sitemap.get(`${ABSOLUTE}/${page.slug}.html`), page.lastChanged, `sitemap <lastmod> of ${page.slug}`);
    const html = await read(fixture, page.slug);
    const at = html.indexOf("Last changed");
    if (at >= 0) {
      footers += 1;
      const footer = html.slice(at, at + 240).split(/<\/(?:p|div|footer)>/)[0];
      if (page.lastChanged) assert.ok(footer.includes(page.lastChanged), `the footer of ${page.slug} shows ${page.lastChanged}: ${footer}`);
      else assert.doesNotMatch(footer, /\d{4}-\d{2}-\d{2}/, `the footer of ${page.slug} shows no date, since it has none`);
    }
    const twin = await readFile(path.join(fixture.out, ...`${page.slug}.md`.split("/")), "utf8");
    const field = /^last-changed:\s*(.*)$/m.exec(twin.split("\n").slice(0, 40).join("\n"));
    if (field) {
      twins += 1;
      if (page.lastChanged) assert.ok(field[1].includes(page.lastChanged), `the twin of ${page.slug} says last-changed ${page.lastChanged}, not ${field[1]}`);
      else assert.doesNotMatch(field[1], /\d{4}-\d{2}-\d{2}/, `the twin of ${page.slug} has no date, since the page has none`);
    }
  }
  t.diagnostic(`agreement checked: sitemap ${result.sequence.length}, footer ${footers}, twin ${twins}`);
}

test("outside a git checkout no page has a date, and the sitemap claims none", async (t) => {
  const fixture = await makeFixture(t);
  const result = await build(fixture, { baseUrl: ABSOLUTE });
  assert.ok(result.pages.every((page) => page.lastChanged === null && page.lastChangedStatus === "no-history"));
  assert.equal(result.contentDates.history, "none");
  assert.doesNotMatch(await readFile(path.join(fixture.out, "sitemap.xml"), "utf8"), /lastmod/);
});

test("the newest commit to a page or a file it includes dates the page, as a UTC day, and the outputs agree (known positive)", async (t) => {
  const fixture = await gitFixture(t);
  await appendFile(path.join(fixture.root, INCLUDED), "console.log(two);\n");
  commitAll(fixture.root, D2, "change the included example");

  const result = await build(fixture, { baseUrl: ABSOLUTE });
  const pages = bySlug(result);
  assert.equal(pages.get("cookbook/01-hello").lastChanged, "2026-05-03", "the page that includes the changed file is re-dated");
  assert.equal(pages.get("cookbook/01-hello").lastChangedStatus, "committed");
  const redated = result.pages.filter((page) => page.lastChanged !== "2026-03-01").map((page) => page.slug);
  assert.deepEqual(redated, ["cookbook/01-hello"], "no other page moves");
  assert.deepEqual(result.contentDates, { history: "git", committed: result.pages.length, shallow: 0, uncommitted: 0, unknown: 0, "no-history": 0 });
  await assertOutputsAgree(t, fixture, result);
});

test("an uncommitted page or include shows no date, and a --release build refuses it", async (t) => {
  const fixture = await gitFixture(t);
  await appendFile(path.join(fixture.root, "docs/public-docs/guides/agents.md"), "\nOne more line.\n");
  git(fixture.root, ["add", "docs/public-docs/guides/agents.md"]); // staged is still uncommitted
  await writeFile(path.join(fixture.root, "docs/public-docs/deploy/new.md"), "# New\n\nNot committed yet.\n");
  await appendFile(path.join(fixture.root, INCLUDED), "console.log(one);\n");

  const result = await build(fixture, { baseUrl: ABSOLUTE });
  const pages = bySlug(result);
  for (const slug of ["guides/agents", "deploy/new", "cookbook/01-hello"]) {
    assert.equal(pages.get(slug).lastChanged, null, `${slug} has no date`);
    assert.equal(pages.get(slug).lastChangedStatus, "uncommitted", slug);
  }
  assert.equal(pages.get("installation").lastChanged, "2026-03-01", "a clean page keeps its date");
  assert.equal(result.contentDates.uncommitted, 3);
  const sitemap = await lastmods(fixture.out);
  assert.equal(sitemap.get(`${ABSOLUTE}/guides/agents.html`), null, "no <lastmod> rather than the build date");
  await assertOutputsAgree(t, fixture, result);

  await assert.rejects(build(fixture, { release: true, evidence: await passingEvidence(t, fixture.root) }), /--release build needs committed sources, and 3 page\(s\).*guides\/agents \(docs\/public-docs\/guides\/agents\.md\)/);
  commitAll(fixture.root, D3);
  const committed = await build(fixture, { release: true, evidence: await passingEvidence(t, fixture.root) });
  assert.equal(bySlug(committed).get("guides/agents").lastChanged, "2026-07-04", "committing gives the date back");
});

test("a move without edits keeps the date of the last edit; a move with edits is an edit", async (t) => {
  const fixture = await gitFixture(t);
  git(fixture.root, ["mv", "docs/public-docs/stray.md", "docs/public-docs/deploy/stray.md"]);
  commitAll(fixture.root, D2, "move only");
  let pages = bySlug(await build(fixture));
  assert.equal(pages.get("deploy/stray").lastChanged, "2026-03-01");

  git(fixture.root, ["mv", "docs/public-docs/deploy/stray.md", "docs/public-docs/guides/stray.md"]);
  await appendFile(path.join(fixture.root, "docs/public-docs/guides/stray.md"), "\nMoved and edited.\n");
  commitAll(fixture.root, D3, "move and edit");
  pages = bySlug(await build(fixture));
  assert.equal(pages.get("guides/stray").lastChanged, "2026-07-04");
});

test("a generated page is dated by its generator and the data its note names", async (t) => {
  const note = "> Generated by `scripts/docs/gen-env.mjs` — do not edit by hand. Descriptions live in `scripts/docs/env.json`; run `node scripts/docs/gen-env.mjs`.";
  const fixture = await gitFixture(t, {
    "docs/public-docs/reference/env.md": `# Environment variables\n\n${note}\n\n| Name | Meaning |\n| --- | --- |\n| \`A\` | a |\n`,
    "scripts/docs/gen-env.mjs": "// writes reference/env.md\n",
    "scripts/docs/env.json": "{}\n"
  });
  assert.deepEqual(generatorInputs(["# Environment variables", "", note]), ["scripts/docs/gen-env.mjs", "scripts/docs/env.json"]);
  await writeFile(path.join(fixture.root, "scripts/docs/env.json"), '{ "A": "a" }\n');
  commitAll(fixture.root, D2, "data only");
  const pages = bySlug(await build(fixture));
  assert.equal(pages.get("reference/env").lastChanged, "2026-05-03");
  assert.equal(pages.get("reference/cli").lastChanged, "2026-03-01", "a hand-written page is not a generated one");
});

test("a shallow clone warns and falls back to the clone's commit date", async (t) => {
  const fixture = await gitFixture(t);
  await appendFile(path.join(fixture.root, INCLUDED), "console.log(two);\n");
  commitAll(fixture.root, D2);
  const parent = await mkdtemp(path.join(os.tmpdir(), "omega-docs-shallow-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const clone = path.join(parent, "clone");
  git(parent, ["clone", "-q", "--depth", "1", pathToFileURL(fixture.root).href, clone]);
  const out = path.join(parent, "site");
  const run = spawnSync(process.execPath, [BUILD, "--repo-root", clone, "--out", out, "--base-url", ABSOLUTE], {
    encoding: "utf8",
    env: { ...process.env, NODE_NO_WARNINGS: "1" }
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stderr, /content dates: shallow clone; \d+ page\(s\) show the date of the clone's oldest commit/);
  const dates = new Set((await lastmods(out)).values());
  assert.deepEqual([...dates], ["2026-05-03"], "every page falls back to the one commit the clone has");
});

test("the one-pass log: newest commit wins, pure moves chain, deletions and merges date nothing", () => {
  const record = (sha, date, ...entries) => `\u001e${sha} ${date}\0\n${entries.flat().join("\0")}\0`;
  const log = [
    record("c5", "2026-05-01T00:00:00Z", ["M", "docs/b.md"]),
    record("c4", "2026-04-01T00:00:00Z", ["R100", "docs/a.md", "docs/b.md"], ["D", "docs/gone.md"]),
    record("m3", "2026-03-15T00:00:00Z"),
    record("c3", "2026-03-01T00:00:00Z", ["M", "docs/a.md"], ["R087", "docs/old.md", "docs/new.md"]),
    record("c0", "2026-06-01T00:00:00Z", ["A", "docs/late.md"]),
    record("c1", "2026-01-01T00:00:00Z", ["A", "docs/a.md"], ["A", "docs/old.md"], ["A", "docs/gone.md"])
  ].join("");
  const dates = parseLog(log);
  assert.equal(utcDay(dates.get("docs/b.md").at), "2026-05-01");
  assert.equal(dates.has("docs/a.md"), false, "a.md's history belongs to b.md, its current name");
  assert.equal(dates.get("docs/new.md").commit, "c3", "a move with edits is an edit");
  assert.equal(dates.get("docs/gone.md").commit, "c1", "a deletion is not a content date");
  assert.equal(dates.get("docs/late.md").commit, "c0", "the newest date wins, not the first record printed");
  assert.deepEqual([...parseStatus(" M docs/a.md\0A  docs/b.md\0?? docs/c d.md\0")], ["docs/a.md", "docs/b.md", "docs/c d.md"]);
});

test("a page's inputs are its source, its include targets and nothing it only links", () => {
  const markdown = [
    "# Page",
    "",
    "See [the example](../../examples/x.ts) and `examples/y.ts`.",
    "",
    "<!-- include: examples/docs/a.ts#L1-L2 -->",
    `${FENCE}ts`,
    "a",
    FENCE,
    "",
    "<!-- verified-by: scripts/run.sh -->",
    "<!-- include: examples/docs/./b.ts -->",
    `${FENCE}ts`,
    "<!-- include: examples/docs/not-a-marker.ts -->",
    FENCE,
    "",
    "<!-- include: ../outside.ts -->",
    `${FENCE}ts`,
    FENCE
  ].join("\n");
  const scan = scanSource(markdown);
  assert.deepEqual(pageInputs("docs/public-docs/page.md", scan.fences, scan.lines), ["docs/public-docs/page.md", "examples/docs/a.ts", "examples/docs/b.ts"]);
  const history = {
    available: true,
    boundary: new Set(["b0"]),
    dirty: new Set(),
    dates: new Map([
      ["docs/public-docs/page.md", { at: Date.parse(D1), commit: "c1" }],
      ["examples/docs/b.ts", { at: Date.parse(D3), commit: "b0" }]
    ])
  };
  assert.deepEqual(contentDate(history, ["docs/public-docs/page.md", "examples/docs/a.ts", "examples/docs/b.ts"]), {
    date: "2026-07-04",
    status: "shallow",
    commit: "b0",
    dirty: []
  });
  assert.equal(contentDate(history, ["docs/public-docs/untracked.md"]).status, "unknown");
  assert.equal(addDays("2026-03-01", 180), "2026-08-28");
});
