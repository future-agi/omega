// Keyless test for cookbook 75. Run: node --test examples/cookbook/75-read-omega-docs-with-an-agent/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { scriptedModel } from "@omega/core/testing";
import { READ_ONLY_DOCS_TOOLS, askTheDocs, buildDocs, checkoutCommit, createModel } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

let site;
before(() => {
  const changelog = readFileSync(new URL("../../../CHANGELOG.md", import.meta.url), "utf8");
  const installation = readFileSync(new URL("../../../docs/public-docs/get-started/installation.md", import.meta.url), "utf8");
  const billingEntry = changelog.split("\n").find((line) => line.includes("Both still bill the project."));
  assert.ok(billingEntry, "the historical billing entry exists");
  const anchor = /\[Installation\]\(docs\/public-docs\/get-started\/installation\.md#([^)]*)\)/.exec(billingEntry)?.[1];
  assert.equal(anchor, "cli-embedding-and-billing", "the historical billing link targets the current billing section");
  assert.match(installation, /^### CLI embedding and billing$/m, "the target heading exists");
  site = buildDocs();
});

test("the agent searches the docs, reads the hit, and answers with the canonical URL the tools returned", async () => {
  const model = createModel();
  const { output, mounted, approvals } = await askTheDocs({ site, model });

  // The server's tools, imported under docs_ and untrusted: every one is gated.
  assert.ok(mounted.toolNames.includes("docs_search_docs") && mounted.toolNames.includes("docs_get_page"));
  for (const tool of mounted.tools) {
    assert.equal(tool.annotations.risk, "high", tool.name);
    assert.equal(tool.annotations.approval.mode, "on-risk", tool.name);
  }
  assert.deepEqual(model.requests[0].tools.map((schema) => schema.name).sort(), [...mounted.toolNames].sort());

  // The agent called the imported search tool, then the page tool; the approver allowed both.
  assert.deepEqual(output.toolResults.map((call) => [call.name, call.ok]), [["docs_search_docs", true], ["docs_get_page", true]]);
  assert.deepEqual(approvals, READ_ONLY_DOCS_TOOLS.map((toolName) => ({ toolName, approved: true })));

  // What the search tool returned: a canonical URL on every hit, and the commit the docs were built from.
  const search = output.toolResults[0].content.structuredContent;
  assert.equal(search["doc-version"], checkoutCommit());
  assert.ok(search.hits.length > 0 && search.hits.every((hit) => typeof hit.canonical === "string" && hit.canonical.startsWith("/")));

  // Turn 2 was built from that recorded result: the page it asked for is the top hit's canonical URL.
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown[0].structuredContent.hits, search.hits);
  const asked = model.requests[2].messages.filter((message) => message.role === "assistant").at(-1).toolCalls[0];
  assert.deepEqual([asked.name, asked.arguments], ["docs_get_page", { path: search.hits[0].canonical, lines: 12 }]);
  const page = output.toolResults[1].content.structuredContent;
  assert.equal(page["doc-version"], checkoutCommit());
  assert.equal(page.canonical, search.hits[0].canonical);

  // Turn 3 was built from the page: the variable it names is on the page, and the URL it cites is the page's.
  assert.match(output.content, /^Set OMEGA_\w+=1\. Source: \/\S+$/);
  assert.ok(output.content.endsWith(`Source: ${page.canonical}`));
  const variable = /Set (OMEGA_\w+)=1/.exec(output.content)[1];
  assert.ok(page.text.includes(`\`${variable}\``), `${variable} is on the page the tool returned`);
});

test("the approver denies every tool that is not read-only, and the server never sees the call", async () => {
  const feedbackFile = join(tempDir("omega-cookbook-75-feedback-"), "feedback.jsonl");
  const model = scriptedModel({
    id: "scripted-writer",
    turns: [{ content: "", toolCalls: [{ id: "call_feedback", name: "docs_submit_feedback", arguments: { path: "reference/env", problem: "test" } }] }, "Not allowed."]
  });
  const { output, approvals } = await askTheDocs({ site, feedbackFile, model, question: "Report a problem." });
  assert.deepEqual(approvals, [{ toolName: "docs_submit_feedback", approved: false }]);
  assert.equal(output.toolResults[0].ok, false);
  assert.equal(existsSync(feedbackFile), false, "the denied call never reached the server");
});

test("node examples/cookbook/75-read-omega-docs-with-an-agent/index.mjs builds the docs, asks, and cites", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 180_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^tools: docs_search_docs, docs_get_page$/m);
  assert.match(run.stdout, /^approvals asked: docs_search_docs=approved, docs_get_page=approved$/m);
  assert.match(run.stdout, /^doc-version matches HEAD: true$/m);
  assert.match(run.stdout, /^answer: Set OMEGA_\w+=1\. Source: \/\S+$/m);
});
