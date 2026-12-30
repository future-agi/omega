// The Challenges of "Answer questions over your documents": each solution runs keyless against
// recorded OpenAI replies (challenge 3 also against a stand-in embeddings server with hand-made
// vectors), and each test checks the change the challenge asks for.
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { test } from "node:test";
import type { RunOutput } from "@future-agi/omega-core";
import type { MemoryRecallExplanation, MemoryStore } from "@future-agi/omega-memory";
import { localEmbedder } from "../06-by-meaning.ts";
import { withTempFile } from "../checkpoint.ts";
import { withEmbeddingsStandIn } from "../embeddings-stand-in.ts";
import { KEEP_TOP_THREE, quote, recalled, TRAVEL_RULE, withTurns } from "../replies.ts";
import { main as updateADocument } from "./01-update-a-document.ts";
import { main as aSecondCompany } from "./02-a-second-company.ts";
import { main as aSecondParaphrase } from "./03-a-second-paraphrase.ts";

type Log = { mock: { calls: { arguments: unknown[] }[] } };
const lines = (log: Log) => log.mock.calls.map((c) => String(c.arguments[0]));

test("challenge 1: the new version replaces the old chunks, and the answer quotes the new rule", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // The store reads its file again on each call, so list it before the temporary directory goes.
  const { requests, records } = await withTempFile(async (file) => {
    const run = await withTurns([quote(/Expenses over \$[\d,]+ need [^.]+\./)], () => updateADocument(undefined, file));
    return { ...run, records: await (run.result as MemoryStore).list() };
  });
  assert.deepEqual(lines(log), ["A: Expenses over $1,000 need director approval before you pay. [1] (handbook.md, Expenses)"]);
  const shown = recalled(requests[0]!.view.system).map((entry) => entry.text).join("\n");
  assert.doesNotMatch(shown, /\$500/, "the old rule is not recalled");
  assert.equal(records.length, 4, "one handbook chunk replaced three; the office rows and IT page stay");
});

test("challenge 2: a Globex employee is shown only Globex's chunk; Acme's six are not even counted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withTempFile((file) =>
    withTurns([quote(/Expenses over \$200 need [^.]+\./)], () => aSecondCompany(undefined, file))
  );
  assert.deepEqual(lines(log), [
    "globex: Expenses over $200 need finance approval. [1] (guide.md, Expenses)",
    "chunks the explanation counts: 1, Globex's own"
  ]);
  const shown = recalled(requests[0]!.view.system);
  assert.equal(shown.length, 1);
  assert.doesNotMatch(requests[0]!.view.system, /director approval|acme/i);
  const { why } = result as { result: RunOutput; why: MemoryRecallExplanation };
  assert.equal(why.withheld.length, 0, "no Acme chunk is itemized");
});

test("challenge 3: words rank the Remote work rule first; meaning ranks Travel first, and the agent quotes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withTempFile((file) =>
    withEmbeddingsStandIn((standIn) =>
      withTurns([KEEP_TOP_THREE, quote(TRAVEL_RULE)], () =>
        aSecondParaphrase(undefined, localEmbedder(`${standIn.url}/v1`), dirname(file))
      )
    )
  );
  assert.deepEqual(lines(log), [
    "by words, first: handbook.md, Remote work",
    "by meaning: Book all travel at least 14 days ahead through the travel desk. [1] (handbook.md, Travel)"
  ]);
  // The selection call names the candidates in the order recall ranked them, before the scripted
  // reply keeps the first three: the ranking, not the reply, puts Travel first.
  assert.equal(requests.length, 2, "one selection call, then the answer");
  const candidates = requests[0]!.view.messages.map((message) => message.text).join("\n");
  assert.match(candidates, /\{"id":"m1"[^}]*"content":"Book all travel/, "the Travel rule is the first candidate");
  const shown = recalled(requests[1]!.view.system);
  assert.match(shown[0]!.text, /Book all travel/, "the Travel rule is the first chunk the model is shown");
  assert.match((result as RunOutput).memoriesRecalled![0]!.content, /^Book all travel/, "and the run recalled it first");
});
