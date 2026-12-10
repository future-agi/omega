import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, checkEnv, findings } from "./_fixture-a4.mjs";
import { linkKind, repositoryLinks } from "./public-links.mjs";
import { REPO_URL } from "./_site.mjs";

test("public-links: every kind of link into the repository is classified; other links are not", () => {
  const html = [
    `<a href="${REPO_URL}/edit/dev/docs/public-docs/index.md">Edit this page</a>`,
    `<a href="${REPO_URL}/issues/new?title=Docs">Report a problem</a>`,
    `<a href="${REPO_URL}/blob/dev/docs/public-docs/index.md">Suggest an edit</a>`,
    `<a href="${REPO_URL}/blob/dev/docs/public-docs/index.md"><span>Open on GitHub</span><small>The Markdown source</small></a>`,
    `<a class="icon-btn" href="${REPO_URL}" aria-label="GitHub"><svg></svg></a>`,
    `<a class="code-chip" href="${REPO_URL}/blob/dev/examples/x.test.mjs">Tested</a>`,
    `<a href="https://github.com/future-agi/other-repo/blob/dev/x">another repository</a>`,
    `<a href="${REPO_URL}-fork/blob/x">a fork with a longer name</a>`,
    `<a href="guides/tools.html">a page</a>`
  ].join("\n");
  assert.deepEqual(repositoryLinks(html, REPO_URL), {
    edit: [`${REPO_URL}/edit/dev/docs/public-docs/index.md`, `${REPO_URL}/blob/dev/docs/public-docs/index.md`],
    report: [`${REPO_URL}/issues/new?title=Docs`],
    "open-on-github": [`${REPO_URL}/blob/dev/docs/public-docs/index.md`],
    repository: [REPO_URL],
    source: [`${REPO_URL}/blob/dev/examples/x.test.mjs`]
  });
  assert.equal(linkKind(`${REPO_URL}/tree/dev/examples`, "examples/", REPO_URL), "source");
  assert.deepEqual(repositoryLinks('<a href="https://docs.invalid/index.html">Home</a>', REPO_URL), {});
});

test("public-links: a build that is not declared public and links into the repository warns per page and kind, and fails --release (known positive)", (t) => {
  const root = a4Tree(t, {
    // A hand-written absolute URL: the builder passes it through whatever it does with its own links.
    "docs/public-docs/how-to/source.md": `# Read the source\n\nThe retry code is [on GitHub](${REPO_URL}/blob/dev/examples/docs/how-to/retry.ts).\n`
  });
  const development = checkEnv(root, ["--only", "public-links"]);
  assert.equal(development.status, 0, development.stdout + development.stderr);
  assert.deepEqual(development.json.violations, []);
  const warned = findings(development, "public-links");
  assert.ok(warned.some(([file, code]) => file === "docs/public-docs/how-to/source.md" && code === "source"), JSON.stringify(warned));
  assert.ok(warned.every(([, code, key]) => code === key && ["edit", "report", "open-on-github", "repository", "source"].includes(code)), JSON.stringify(warned));
  const release = checkEnv(root, ["--only", "public-links", "--release"]);
  assert.equal(release.status, 1);
  assert.deepEqual(findings(release, "public-links"), warned);
});

test("public-links: with OMEGA_DOCS_REPO_PUBLIC=1 the links are allowed and nothing is probed (clean, A4-CR3.6)", (t) => {
  const result = assertSilent(a4Tree(t), "public-links", { OMEGA_DOCS_REPO_PUBLIC: "1" });
  assert.ok(result.json.gates.notes.some((note) => note.includes("OMEGA_DOCS_REPO_PUBLIC")), JSON.stringify(result.json.gates.notes));
});
