// The research-assistant tutorial, step by step, with no key and no network. Each test runs one
// step's file against the recorded web and model, and checks what that step adds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHttpWebFetchPort, createMemoryEventLog } from "@future-agi/omega-core";
import { main as step1 } from "./01-researcher.ts";
import { main as step2, PARTS } from "./02-fan-out.ts";
import { claimTool, main as step3, SCOPE, verifiedClaims, verifyClaims } from "./03-verified-claims.ts";
import { main as step4, replyOf, reviewClaims, searchProblem } from "./04-review.ts";
import {
  ANSWER_1,
  BRIEF,
  BUSY,
  CLAIMS,
  FINDING_LOCKING,
  FINDING_WRITERS,
  MODEL,
  QUESTION,
  REVIEW,
  WAL,
  recordedPages,
  modelTurn,
  recordedWeb,
  withRecordedWeb,
  withSource
} from "./recorded.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((call) => call.arguments[0]);

test("step 1: the researcher searches twice at once, reads both pages, and cites them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const reads: string[] = [];
  const { result, requests, searches, maxSearchesInFlight } = await withRecordedWeb(() => step1(MODEL, recordedWeb(reads)));

  assert.deepEqual(lines(log), [
    'web_search "SQLite concurrent writers": 2 hit(s)',
    'web_search "SQLite busy timeout": 1 hit(s)',
    `web_fetch ${WAL} (Write-Ahead Logging)`,
    `web_fetch ${BUSY} (Set A Busy Timeout)`,
    `answer: ${ANSWER_1}`
  ]);
  assert.equal(result.content, ANSWER_1);
  assert.equal(requests.length, 3, "search, read, answer");
  assert.deepEqual(requests[0]!.view.tools, ["web_search", "web_fetch"]);
  assert.ok(requests[0]!.view.messages.some((m) => m.role === "user" && m.text === QUESTION));

  // toolConcurrency: 4 lets the two read-only searches of one turn run together.
  assert.equal(maxSearchesInFlight, 2);
  assert.deepEqual(searches.map((s) => [s.query, s.count, s.key]), [
    ["SQLite concurrent writers", "3", "<key>"],
    ["SQLite busy timeout", "3", "<key>"]
  ]);
  // The model read the search results, then the pages' own text, not the snippets.
  assert.match(requests[1]!.view.toolResults[0]!.output, /"url":"https:\/\/sqlite.org\/wal.html"/);
  assert.deepEqual(reads, [WAL, BUSY]);
  const pageText = requests[2]!.view.toolResults.map((r) => r.output).join("\n");
  assert.match(pageText, /there can only be one writer at a time/);
  assert.match(pageText, /sleeps for a specified amount of time when a table is locked/);
});

test("step 2: two researchers run in one superstep, each on its own part, and the join merges them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withRecordedWeb(() => step2(MODEL, recordedWeb()));

  assert.equal(run.status, "succeeded");
  const superstep = Object.fromEntries(run.steps.map((step) => [step.nodeId, step.superstep]));
  assert.deepEqual(superstep, { input: 0, writers: 1, locking: 1, findings: 2, final: 3 });
  assert.deepEqual(run.output, [`writers: ${FINDING_WRITERS}`, `locking: ${FINDING_LOCKING}`]);
  assert.deepEqual(lines(log), [
    "superstep 0: input",
    "superstep 1: writers, locking",
    "superstep 2: findings",
    "superstep 3: final",
    `writers: ${FINDING_WRITERS}`,
    `locking: ${FINDING_LOCKING}`
  ]);

  assert.equal(requests.length, 6, "three model calls per researcher");
  for (const part of Object.values(PARTS)) {
    const own = requests.filter((r) => r.view.system.includes(part));
    assert.equal(own.length, 3);
    assert.deepEqual(own[0]!.view.tools, ["web_search", "web_fetch"]);
    assert.deepEqual(own[0]!.view.messages, [{ role: "user", text: QUESTION }]);
  }
  // Both researchers' first calls went out before either researcher's second call.
  const firstTwo = requests.slice(0, 2).map((r) => r.view.toolResults.length);
  assert.deepEqual(firstTwo, [0, 0]);
});

test("step 3: every claim starts unverified, and only claims whose quote is on the page are promoted", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const reads: string[] = [];
  const { result, requests } = await withRecordedWeb(() => step3(MODEL, recordedWeb(reads)));

  assert.deepEqual(lines(log), [
    `passed -> promote: ${CLAIMS.oneWriter.claim}`,
    `passed -> promote: ${CLAIMS.readersAndWriter.claim}`,
    `passed -> promote: ${CLAIMS.busyHandler.claim}`,
    `failed -> reject: ${CLAIMS.fiveSeconds.claim}`,
    "verified claims (3):",
    `  - ${withSource(CLAIMS.oneWriter)}`,
    `  - ${withSource(CLAIMS.readersAndWriter)}`,
    `  - ${withSource(CLAIMS.busyHandler)}`
  ]);
  // Each verified claim carries the URL of the page that supports it.
  assert.deepEqual(result.verified, [
    `${CLAIMS.oneWriter.claim} (${WAL})`,
    `${CLAIMS.readersAndWriter.claim} (${WAL})`,
    `${CLAIMS.busyHandler.claim} (${BUSY})`
  ]);

  // The researchers were offered record_claim and told each claim is unverified when recorded.
  const claimed = requests.filter((r) => r.view.tools.includes("record_claim"));
  assert.equal(claimed.length, 8);
  const recorded = requests.flatMap((r) => r.view.toolResults).filter((r) => r.output.includes('"recorded"'));
  assert.equal(recorded.length, 4);
  assert.ok(recorded.every((r) => r.output.includes('"tier":"unverified"')));
  // The verifier read every cited page itself, after the researchers had.
  assert.deepEqual(reads.slice(-4), [WAL, WAL, BUSY, BUSY]);
});

test("step 3: the receipt, the decision and the tier of a claim, checked on their own", async () => {
  const log = createMemoryEventLog();
  const record = claimTool(log);
  const context = { agent: { id: "locking" } } as Parameters<typeof record.execute>[1];
  await record.execute({ ...CLAIMS.busyHandler }, context);
  await record.execute({ ...CLAIMS.fiveSeconds }, context);
  assert.deepEqual(verifiedClaims(log), [], "a view hides unverified claims");

  const outcomes = await verifyClaims(log, recordedPages());
  assert.deepEqual(outcomes.map((o) => [o.receipt, o.decision]), [["passed", "promote"], ["failed", "reject"]]);
  const [good, bad] = log.list().filter((event) => event.kind === "claim");
  assert.equal(log.effectiveTier(good!.id), "durable");
  assert.equal(log.effectiveTier(bad!.id), "unverified");
  assert.deepEqual(verifiedClaims(log), [withSource(CLAIMS.busyHandler)]);
  assert.equal(good!.producer.id, "locking", "the claim names the researcher that recorded it");
  assert.equal(good!.scope.id, SCOPE.id);

  // A second pass verifies nothing again: promoted claims are durable, the rejected one stays out.
  const again = await verifyClaims(log, recordedPages());
  assert.deepEqual(again.map((o) => o.decision), ["reject"]);
});

test("step 3: a page that cannot be read fails the claim instead of the run", async () => {
  const log = createMemoryEventLog();
  const record = claimTool(log);
  const context = { agent: { id: "writers" } } as Parameters<typeof record.execute>[1];
  await record.execute({ claim: "A page that is gone.", url: "https://sqlite.org/missing.html", quote: "gone" }, context);
  const outcomes = await verifyClaims(log, recordedPages());
  assert.deepEqual(outcomes.map((o) => [o.receipt, o.decision]), [["failed", "reject"]]);
});

test("step 4: the society reviews the verified claims only, and the writer is handed the review", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRecordedWeb(() => step4(MODEL, recordedWeb()));

  assert.deepEqual(lines(log), [
    "claims: 3 verified, 1 rejected",
    "review: rita done",
    "brief: wes done",
    "status: completed",
    `brief: ${BRIEF}`
  ]);
  assert.equal(result.society!.status, "completed");
  assert.equal(result.brief, BRIEF);
  assert.equal(requests.length, 10, "four calls per researcher, one per society member");

  const review = requests.find((r) => r.view.system.includes("Complete subtask review:"))!;
  const writer = requests.find((r) => r.view.system.includes("Complete subtask brief:"))!;
  assert.match(review.view.system, /^You are agent rita\./);
  assert.match(writer.view.system, /^You are agent wes\./);
  const reviewInput = review.view.messages[0]!.text;
  assert.ok(reviewInput.includes(`1) ${withSource(CLAIMS.oneWriter)}`));
  assert.ok(reviewInput.includes(`3) ${withSource(CLAIMS.busyHandler)}`));
  assert.ok(!reviewInput.includes(CLAIMS.fiveSeconds.claim), "the rejected claim never reaches the society");
  const writerInput = writer.view.messages[0]!.text;
  assert.ok(writerInput.includes("Prior completed subtask artifacts:"));
  assert.ok(writerInput.includes(REVIEW), "the writer is handed the review");
  assert.ok(writerInput.includes("keeping each claim's URL next to the sentence that uses it"));
  assert.ok(result.brief?.includes(`(${WAL})`) && result.brief.includes(`(${BUSY})`), "the brief cites its sources");
  assert.deepEqual(
    review.view.tools,
    ["ask_member"],
    "a member built from workerProvider is offered only ask_member (askMember is on by default)"
  );
  assert.ok(requests.indexOf(review) < requests.indexOf(writer), "the brief depends on the review");
});

test("step 4: the brief is the writer's own reply, even when that reply holds a --- line", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ruled = `${BRIEF}\n---\nSources: ${WAL}, ${BUSY}`;
  const { result } = await withRecordedWeb(
    () => step4(MODEL, recordedWeb()),
    (view) => (view.system.includes("Complete subtask brief:") ? { text: ruled } : modelTurn(view))
  );
  assert.equal(result.brief, ruled);
  assert.equal(lines(log).at(-1), `brief: ${ruled}`);
  // The merged text joins the members' results with the same --- line, so splitting it cuts the brief.
  assert.equal(result.society.mergedArtifact, `${REVIEW}\n---\n${ruled}`);
  assert.equal(result.society.mergedArtifact.split("\n---\n").at(-1), `Sources: ${WAL}, ${BUSY}`);
});

test("step 4: when the review fails, the writer never runs, and the assistant prints no brief", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRecordedWeb(
    () => step4(MODEL, recordedWeb()),
    (view) => (view.system.includes("Complete subtask review:") ? { text: "" } : modelTurn(view))
  );
  assert.deepEqual(lines(log), [
    "claims: 3 verified, 1 rejected",
    "review: rita failed",
    "brief: wes failed",
    "status: failed",
    "brief: none, because the writer did not finish"
  ]);
  assert.equal(result.brief, undefined);
  assert.deepEqual(result.society!.subtaskExecution?.map((s) => [s.subtaskId, s.state, s.attempts]), [
    ["review", "failed", 1],
    ["brief", "failed", 0]
  ]);
  assert.match(replyOf(result.society!, "review") ?? "", /^worker-error:review:rita:/);
  assert.equal(replyOf(result.society!, "brief"), undefined, "the writer was never asked");
});

test("step 4: with no verified claim, the writer is never asked, and the assistant prints no brief", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // Every page is gone, so every quote fails its check: a live run sees this when a model misquotes.
  const gone = createHttpWebFetchPort({ fetchImpl: async () => new Response("gone", { status: 404 }) });
  const { result, requests } = await withRecordedWeb(() => step4(MODEL, { ...recordedWeb(), pages: gone }));
  assert.deepEqual(lines(log), ["claims: 0 verified, 4 rejected", "brief: none, because no claim was verified"]);
  assert.equal(result.brief, undefined);
  assert.equal(result.society, undefined, "no society runs on nothing");
  assert.equal(requests.length, 8, "the researchers' calls only: no reviewer, no writer");
});

test("step 4: when every keyless search is refused, the assistant says why there is no brief", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  // No search key, so web_search falls back to DuckDuckGo, which answers 202 (its anti-bot reply).
  // The researchers search, find nothing, and record no claim.
  const nothingFound = (view: Parameters<typeof modelTurn>[0]) =>
    view.toolResults.length === 0 ? modelTurn(view) : { text: "The searches returned nothing to cite." };
  const { result, searches } = await withRecordedWeb(() => step4(MODEL, { env: {}, pages: recordedPages() }), nothingFound);
  const printed = lines(log) as string[];
  assert.deepEqual(printed.slice(0, 2), ["claims: 0 verified, 0 rejected", "brief: none, because no claim was verified"]);
  assert.equal(printed.length, 3);
  assert.match(printed[2]!, /^search: every web search failed: web_search failed: Web search did not run: the free search service did not answer this machine\. /);
  assert.equal(result.brief, undefined);
  assert.ok(searches.length > 0 && searches.every((s) => s.key === null), "only keyless searches ran");
});

test("step 4: searchProblem names the cause only when no search found a page", () => {
  assert.equal(searchProblem([]), "web search never ran");
  assert.equal(searchProblem([{ ok: true, resultCount: 2 }, { ok: false, error: "boom" }]), undefined);
  assert.equal(searchProblem([{ ok: true, resultCount: 0 }, { ok: false, error: "web_search failed: HTTP 202" }]),
    "every web search failed: web_search failed: HTTP 202");
  assert.equal(searchProblem([{ ok: true, resultCount: 0 }]),
    "every web search returned no results; set BRAVE_API_KEY to use a search API");
});

test("step 4: reviewClaims makes one model call per member with maxPeerRounds: 0", async () => {
  const { result, requests } = await withRecordedWeb(() => reviewClaims([CLAIMS.oneWriter.claim], MODEL));
  assert.equal(requests.length, 2);
  assert.deepEqual(result.subtaskExecution?.map((s) => [s.subtaskId, s.assignee, s.state, s.attempts]), [
    ["review", "rita", "done", 1],
    ["brief", "wes", "done", 1]
  ]);
  assert.equal(result.mergedArtifact, `${REVIEW}\n---\n${BRIEF}`);
  assert.equal(replyOf(result, "review"), REVIEW);
  assert.equal(replyOf(result, "brief"), BRIEF);
});
