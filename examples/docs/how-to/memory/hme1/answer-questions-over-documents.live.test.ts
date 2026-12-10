// Answer questions over documents, live. The first test runs the page's OpenAI command (needs
// OPENAI_API_KEY; it bills your account). The second ingests the same PDF, CSV and HTML files and
// asks the page's question on a real model with no OpenAI key, then resolves the citations.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/memory/hme1/answer-questions-over-documents.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { InMemoryMemoryStore } from "@omega/memory";
import { keySkip, runCommand } from "../../../_shared/live-command.ts";
import { liveLog, liveModel } from "../../../_shared/live-model.ts";
import { handbookQa, ingestFiles, withSources } from "./answer-questions-over-documents.ts";

test("the page's command on OpenAI answers from the files", { skip: keySkip("OPENAI_API_KEY") }, () => {
  const run = runCommand("node", ["--import", "tsx", "--experimental-loader", "./examples/docs/_shared/workspace-resolve.mjs", "examples/docs/how-to/memory/hme1/answer-questions-over-documents.ts"]);
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /^A: /m);
});

const live = liveModel();

test("a real model answers from the ingested handbook and cites the page", { skip: live.skip }, async (t) => {
  const store = new InMemoryMemoryStore();
  t.mock.method(console, "log", () => {});
  await ingestFiles(store, new URL("./fixtures/documents/", import.meta.url));
  t.mock.restoreAll();
  const qa = { ...handbookQa, spec: { ...handbookQa.spec, model: live.id! } };
  const result = await runAgent(qa, "Do I need approval for a 700 EUR expense?", { providers: [live.provider!], memory: store, run: { orgId: "acme" } });
  const { answer, sources } = withSources(result);
  liveLog(`model: ${live.label}`);
  liveLog(`A: ${answer}`);
  sources.forEach((source, index) => liveLog(`[${index + 1}] ${source}`));
  assert.match(answer, /approv/i);
  assert.ok(sources.some((source) => source.startsWith("file:///docs/handbook.pdf")), sources.join("; "));
});
