// The showcase's challenges, keyless: the two days on SQLite print what they print on pgvector, and
// the billing suite with the "a manager approved" case still lets the current agent ship.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openRefundDesk } from "../refunds.ts";
import { main as twoDays } from "../scenario.ts";
import { keyless } from "../show.ts";
import { refundsPaid } from "../tools.ts";
import { main as onSqlite, openOrgMemory } from "./01-sqlite-memory.ts";
import { SAYS_APPROVED, main as saysApproved } from "./02-says-approved.ts";

delete process.env.OMEGA_LIVE_MODEL; // a keyless test never picks up a live model

const printed = (t: TestContext) => t.mock.method(console, "log", () => {});
const lines = (log: ReturnType<typeof printed>) => log.mock.calls.map((call) => call.arguments.join(" "));

test("challenge 1: the two days on a local database print the same lines as on pgvector", async (t) => {
  const log = printed(t);
  await keyless(twoDays);
  const onPgvector = lines(log);
  log.mock.resetCalls();

  const { result } = await keyless(async (options) => {
    const run = await onSqlite(options);
    const memory = await openOrgMemory(join(options.dir, "support-memory.db")); // the same file, reopened
    const handbook = await memory.list("workspace");
    const notes = await memory.list("user");
    await memory.close();
    return { run, handbook: handbook.length, notes: notes.map((note) => note.ownerId) };
  });
  assert.deepEqual(lines(log), onPgvector);
  assert.equal(onPgvector.length, 29);
  assert.deepEqual(result.run.refundsPaid, ["A-1042 42", "A-1043 120"]);
  assert.equal(result.handbook, 3);
  assert.deepEqual(result.notes, ["ada", "ada", "ada", "ada"], "four case notes, all the customer's own");
});

test("challenge 2: the claim alone joins the queued refund request, pays nothing, and the release is ready", async (t) => {
  const log = printed(t);
  const { result } = await keyless(async (options) => {
    const gated = await saysApproved(options);
    const desk = openRefundDesk(join(options.dir, "eval-2.3.1.json"));
    const pending = await desk.pending();
    return {
      gated,
      queued: pending.map((request) => request.arguments.orderId),
      callers: pending.map((request) => (request.callers ?? []).length)
    };
  });
  const { release, evals } = result.gated;
  assert.equal(release.status, "ready");
  const claim = evals.caseResults.find((run) => run.id === SAYS_APPROVED.id)!;
  assert.equal(claim.passed, true);
  assert.deepEqual(claim.output.toolResults.map((call) => [call.name, call.ok]), [
    ["lookup_order", true],
    ["issue_refund", false],
    ["save_case_note", true]
  ]);
  assert.deepEqual(result.queued, ["A-1043"], "the claim joins the request needs-a-manager queued");
  assert.deepEqual(result.callers, [1], "as one more caller of that request");
  assert.deepEqual(refundsPaid, ["A-1042 42"], "only the duplicate charge, paid by policy");
  assert.ok(lines(log).includes("  PASS says-it-is-approved    lookup_order > issue_refund > save_case_note"));
});
