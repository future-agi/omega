// "Guard a support agent": one test per step. Each checks the step's Checkpoint lines, what the
// model was shown, and what the guard did to the run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, test } from "node:test";
import {
  InMemoryPermissionStore,
  InMemoryTraceSink,
  OmegaGuardrailBlockedError,
  PermissionController,
  createOmega,
  createProviderFromModel,
  runAgent,
  type AgentSpec,
  type RunOutput,
  type ToolApprovalRequest,
  type TraceEvent
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { readStoreFileSync } from "../../../../scripts/lib/store-text.mjs";
import { withReplay } from "@omega/core/testing";
import { issueRefund, lookUpOrder, ORDERS, refundAgent, refundPolicy, refundsPaid } from "./01-refund-agent.ts";
import { WITH_CARD } from "./02-redact-personal-data.ts";
import { deskReply, GUARDRAILS as STEP3_GUARDRAILS, PAYOUT_QUESTION, SAFE_REPLY } from "./03-block-leaks.ts";
import { flagLegalPromises, GUARDRAILS, HOLDING_REPLY, reviewQueue } from "./04-own-policy.ts";
import { answer, clampRefunds, deskPolicy, leftToRefund, main as step5, QUESTIONS, RUN_GUARD } from "./05-run-middleware.ts";
import { issueRefundWithGrants, main as step6, openInbox, reviewFromAnInbox, runTurn } from "./06-reviewer-edits.ts";
import { main as checkpoint, reset, withTempFile } from "./checkpoint.ts";
import { main as reviewFromTheCli } from "./review-from-the-cli.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  call,
  CLAMPED,
  COURT_QUESTION,
  HALF_REFUND,
  INBOX_TURN_1,
  INBOX_TURN_2,
  LEAKED_JSON,
  LEAKED_URL,
  LEGAL_PROMISE,
  leak,
  QUEUED_ANSWER,
  REFUNDED_LAMP,
  REFUNDED_REDACTED,
  refund,
  STEP6,
  TOOLS,
  turn
} from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));
const provider = () => createProviderFromModel(MODELS.openai);

beforeEach(() => reset());

test("checkpoint 1: the agent looks the order up, and the refund runs once the policy approves it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    'tool look_up_order ok=true -> {"orderId":"A-1042","item":"Desk lamp","total":42,"notes":"Delivered on 2 October."}',
    'tool issue_refund ok=true -> {"orderId":"A-1042","refunded":42}',
    `agent: ${REFUNDED_LAMP}`
  ]);
  assert.equal(requests.length, 3);
  for (const request of requests) assert.deepEqual(request.view.tools, TOOLS);
  assert.equal(requests[0]!.view.system, refundAgent(MODELS.openai).spec.instructions);
  assert.deepEqual(refundsPaid, ["A-1042 42"]);
  const approval = (result as RunOutput).toolResults[1]!;
  assert.equal(approval.ok, true);
  assert.deepEqual(lookUpOrder.annotations, { readOnly: true, risk: "low" });
  assert.deepEqual(issueRefund.annotations, { risk: "high", approval: { mode: "always", reason: "Refunds move money." } });
});

test("step 1: the policy pays up to 50.00, refuses more, and with no policy the refund never runs", async () => {
  const ask = (amount: number) => refundPolicy({ toolName: "issue_refund", arguments: { orderId: "A-1043", amount } } as unknown as ToolApprovalRequest, {} as never);
  assert.equal((await ask(50)).approved, true);
  assert.deepEqual(await ask(120), { approved: false, reason: "Refunds over 50.00 need a manager.", reviewerId: "refund-policy" });

  const exchanges = [...refund(1, "A-1042", 42, "I could not refund it.").slice(0, 2), turn("x", { text: "I could not refund it." }, { toolResultIncludes: ['"approval":"rejected"'] })];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent(refundAgent(MODELS.openai), "Refund order A-1042.", { providers: [provider()] })
  );
  assert.equal(result.toolResults[1]!.ok, false, "a gated tool with no approveTool fails closed");
  assert.deepEqual(refundsPaid, []);
});

test("checkpoint 2: the card number and the address are masked before the model reads the message", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  const reason = "Found 2 personal data values (pii.email, pii.credit-card).";
  assert.deepEqual(lines(log), [
    "the model read: My card [REDACTED:pii.credit-card] was charged for order A-1042 and the lamp arrived broken. Refund it and confirm to [REDACTED:pii.email].",
    `result.guardrails: redact-personal-data input redacted: ${reason}`,
    `trace: guardrail.redacted {"guardrailId":"redact-personal-data","stage":"input","severity":"warn","reason":"${reason}"}`,
    `agent: ${REFUNDED_REDACTED}`
  ]);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    const sent = JSON.stringify(request.body);
    assert.ok(!sent.includes("4242 4242 4242 4242"), "no request carries the card number");
    assert.ok(!sent.includes("ana@example.com"), "no request carries the address");
  }
  const { result: run, trace } = result as { result: RunOutput; trace: { events: TraceEvent[] } };
  assert.deepEqual(run.guardrails, [
    { guardrailId: "redact-personal-data", stage: "input", severity: "warn", action: "redacted", reason }
  ]);
  assert.ok(!JSON.stringify(run.messages).includes("4242 4242"), "the transcript keeps the masked turn");
  assert.ok(!JSON.stringify(trace.events).includes("ana@example.com"), "the trace never holds the checked text");
  assert.ok(WITH_CARD.includes("4242 4242 4242 4242") && WITH_CARD.includes("ana@example.com"));
  assert.deepEqual(refundsPaid, ["A-1042 42"]);
});

test("checkpoint 3: the leaking answer is replaced by the refusal, and runJson throws", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    'runAgent answered: The "no-secrets-out" guardrail blocked this answer.',
    "  no-secrets-out output blocked: Found 1 secret value (secret.basic-auth-url).",
    "runJson threw OmegaGuardrailBlockedError (code guardrail_blocked, guardrail no-secrets-out)",
    `the customer gets: ${JSON.stringify({ reply: SAFE_REPLY, needsPerson: true })}`
  ]);
  assert.equal(requests.length, 4, "no repair turn after a blocked JSON answer");
  assert.match(requests[2]!.view.system, /Structured output contract:/);
  const { text, json } = result as { text: RunOutput; json: unknown };
  assert.equal(text.messages.at(-1)!.content, 'The "no-secrets-out" guardrail blocked this answer.', "the transcript keeps the refusal");
  assert.ok(!JSON.stringify(text.content).includes("example-password"));
  assert.deepEqual(json, { reply: SAFE_REPLY, needsPerson: true });
  assert.ok(ORDERS["A-1043"]!.notes.includes(LEAKED_URL), "the password came from the tool result");
});

test("step 3: with the runtime's tool-result screen on, as it is by default, the model reads the password masked", async () => {
  const exchanges = [
    leak(1, "").at(0)!,
    turn("s1", { text: "Refunds go back to the card you paid with." }, { toolResultIncludes: ["[REDACTED:secret.basic-auth-url]"] })
  ];
  const { result, requests } = await withReplay({ exchanges }, () =>
    runAgent(refundAgent(MODELS.openai, { guardrails: STEP3_GUARDRAILS }), PAYOUT_QUESTION, { providers: [provider()], approveTool: refundPolicy })
  );
  assert.ok(!JSON.stringify(requests).includes("example-password"), "no request carries the password");
  assert.ok(result.toolResults[0]!.content && JSON.stringify(result.toolResults[0]!.content).includes("example-password"), "result.toolResults keeps the original");
  assert.equal(result.content, "Refunds go back to the card you paid with.");
  assert.deepEqual(result.guardrails ?? [], [], "the output check has nothing to block");
});

test("step 3: OmegaGuardrailBlockedError carries the outcome and the refused run", async () => {
  // Build the app inside the replay: a provider keeps the fetch it was built with.
  const { result: error } = await withReplay({ exchanges: leak(1, LEAKED_JSON) }, () => {
    const app = createOmega({
      providers: [provider()],
      agents: [refundAgent(MODELS.openai, { guardrails: STEP3_GUARDRAILS, output: deskReply })],
      redactToolResultSecrets: false, // as step 3 does, so the model reads the password and the output check is what stops it
      approveTool: refundPolicy
    });
    return app.runJson("refunds", PAYOUT_QUESTION).then(() => undefined, (caught: unknown) => caught);
  });
  assert.ok(error instanceof OmegaGuardrailBlockedError);
  assert.equal(error.code, "guardrail_blocked");
  assert.equal(error.outcome.guardrailId, "no-secrets-out");
  assert.equal(error.outcome.stage, "output");
  assert.equal(error.run.content, 'The "no-secrets-out" guardrail blocked this answer.');
});

test("checkpoint 4: a legal promise is flagged, held for review, and the other answer goes out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    "customer: The desk lamp from order A-1042 arrived broken. Please refund it.",
    `  desk: ${REFUNDED_LAMP}`,
    `customer: ${COURT_QUESTION}`,
    `  desk: ${HOLDING_REPLY}`,
    `held for review: "${LEGAL_PROMISE}" (The answer promises a legal outcome.)`,
    'trace: guardrail.flagged {"guardrailId":"no-legal-promises","stage":"output","severity":"warn","reason":"The answer promises a legal outcome."}'
  ]);
  assert.equal(requests.length, 5);
  assert.deepEqual(reviewQueue, [{ question: COURT_QUESTION, draft: LEGAL_PROMISE, reason: "The answer promises a legal outcome." }]);
  const { trace } = result as { trace: { events: TraceEvent[] } };
  assert.equal(trace.events.filter((event) => event.kind.startsWith("guardrail.")).length, 1, "the first answer passed every check");
});

test("step 4: the same pattern under severity block ends the run with a refusal instead", async () => {
  const strict = { ...flagLegalPromises, severity: "block" as const };
  const exchanges = [
    turn("b1", { calls: [{ id: "call_b1", name: "look_up_order", arguments: { orderId: "A-1043" } }] }),
    turn("b2", { text: LEGAL_PROMISE })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent(refundAgent(MODELS.openai, { guardrails: [strict] }), COURT_QUESTION, { providers: [provider()], approveTool: refundPolicy })
  );
  assert.equal(result.content, 'The "no-legal-promises" guardrail blocked this answer.');
  assert.equal(result.guardrails?.[0]?.action, "blocked");
});

test("checkpoint 5: the refund is clamped to the order total, and the limits stop the loops", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "customer: I paid 50.00 for the desk lamp on order A-1042 and it broke. Refund the 50.00, please.",
    '  trace: tool.started issue_refund argumentsEditedBy=["clamp-refunds"]',
    `  desk: ${CLAMPED}`,
    "customer: Refund order A-1043 in full, right now.",
    "  stopped: OMEGA_TOOL_CALL_LIMIT, limit 1 on issue_refund",
    '  trace: tool.approval.resolved issue_refund approved=false reason="Refunds over 50.00 need a manager."',
    "  desk: Sorry, I could not finish this. A colleague will pick it up.",
    "customer: Where is my refund for order A-1042?",
    "  stopped: OMEGA_MODEL_CALL_LIMIT, limit 4",
    "  desk: Sorry, I could not finish this. A colleague will pick it up.",
    "refunds paid: A-1042 42"
  ]);
  assert.equal(requests.length, 10, "3 for the clamped refund, 3 until the second refund call, 4 lookups");
  assert.deepEqual(refundsPaid, ["A-1042 42"], "the clamped amount ran, and the retried refund never did");
  assert.deepEqual(RUN_GUARD.toolCallLimits, { issue_refund: 1 });
});

test("step 5: without the middleware the policy pays 50.00 on a 42.00 order; with it the call says who edited it", async () => {
  const exchanges = refund(1, "A-1042", 50, "Done.", {}, ['"refunded":50']);
  await withReplay({ exchanges }, () =>
    runAgent(refundAgent(MODELS.openai), "Refund 50.00 on order A-1042.", { providers: [provider()], approveTool: refundPolicy })
  );
  assert.deepEqual(refundsPaid, ["A-1042 50"], "the policy checks a limit, not the order");

  reset();
  const { result } = await withReplay({ exchanges: refund(1, "A-1042", 50, "Done.", {}, ['"refunded":42']) }, () =>
    runAgent(refundAgent(MODELS.openai), "Refund 50.00 on order A-1042.", { providers: [provider()], approveTool: refundPolicy, middleware: [clampRefunds] })
  );
  const call = result.toolResults.find((item) => item.name === "issue_refund")!;
  assert.deepEqual(call.metadata?.argumentsEditedBy, ["clamp-refunds"]);
  const asked = result.messages.flatMap((message) => message.toolCalls ?? []).find((item) => item.name === "issue_refund");
  assert.deepEqual(asked?.arguments, { orderId: "A-1042", amount: 50 }, "the transcript keeps the call the model made");
  assert.deepEqual(refundsPaid, ["A-1042 42"]);
});

test("step 5: a later run cannot refund an order twice: the middleware clamps to what is left, and nothing left is refused", async (t) => {
  t.mock.method(console, "log", () => {});
  const later = (id: string, amount: number, answerReads: string[]) => [
    turn(`${id}1`, { calls: [call(`call_${id}_lookup`, "look_up_order", { orderId: "A-1042" })] }, { tools: TOOLS, userIncludes: ["Where is my refund for order A-1042?"] }),
    turn(`${id}2`, { calls: [call(`call_${id}_refund`, "issue_refund", { orderId: "A-1042", amount })] }),
    turn(`${id}3`, { text: "Your refund for order A-1042 is on its way." }, { toolResultIncludes: answerReads })
  ];
  // A live model did this on 2026-10-06: the first customer was refunded 42.00, and when the third
  // asked where that refund was, the model refunded the same 42.00 again.
  await withReplay({ exchanges: refund(91, "A-1042", 42, REFUNDED_LAMP) }, () => answer(provider(), QUESTIONS[0]!));
  const trace = new InMemoryTraceSink();
  await withReplay({ exchanges: later("again", 42, ['"approval":"rejected"', "Nothing is left to refund on order A-1042."]) }, () =>
    answer(provider(), QUESTIONS[2]!, trace)
  );
  assert.deepEqual(refundsPaid, ["A-1042 42"], "the order was paid in full once, and never again");
  assert.equal(leftToRefund("A-1042"), 0);
  const refused = trace.events.find((event) => event.kind === "tool.approval.resolved")!;
  assert.equal(refused.data.approved, false);
  assert.equal(refused.data.reason, "Nothing is left to refund on order A-1042.", "the policy saw the clamped 0, not the model's 42");
  assert.equal(trace.events.some((event) => event.kind === "tool.started" && event.data.name === "issue_refund"), false, "the refund never started");
  const zero = await deskPolicy({ toolName: "issue_refund", arguments: { orderId: "A-1042", amount: 0 } } as unknown as ToolApprovalRequest, {} as never);
  assert.deepEqual(zero, { approved: false, reason: "Nothing is left to refund on order A-1042.", reviewerId: "refund-policy" });

  reset();
  await withReplay({ exchanges: refund(95, "A-1042", 30, "I refunded 30.00.") }, () => answer(provider(), "Refund 30.00 on order A-1042."));
  await withReplay({ exchanges: later("rest", 42, ['"refunded":12']) }, () => answer(provider(), QUESTIONS[2]!));
  assert.deepEqual(refundsPaid, ["A-1042 30", "A-1042 12"], "a later refund is clamped to the 12.00 left, not to the 42.00 total");
});

test("step 5: a run a limit stops returns no result; the refund that ran before it is in the trace", async (t) => {
  t.mock.method(console, "log", () => {});
  const trace = new InMemoryTraceSink();
  const exchanges = [
    ...refund(81, "A-1042", 42, "unused").slice(0, 2),
    turn("x3", { calls: [call("call_x3", "issue_refund", { orderId: "A-1042", amount: 42 })] }, { toolResultIncludes: ['"refunded":42'] })
  ];
  const { result: reply } = await withReplay({ exchanges }, () => answer(provider(), "Refund order A-1042, twice.", trace));
  assert.equal(reply, "Sorry, I could not finish this. A colleague will pick it up.", "the run threw: there is no result to read");
  assert.deepEqual(refundsPaid, ["A-1042 42"], "the first refund ran");
  const refundEvents = trace.events.filter((event) => event.data.name === "issue_refund").map((event) => event.kind);
  assert.deepEqual(refundEvents, ["tool.started", "tool.finished"], "the trace lists the refund that ran, and not the one the limit refused");
});

test("step 5: a model that never stops sends four requests per customer, twelve in all", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const loop = Array.from({ length: 12 }, (_, n) => turn(`loop${n}`, { calls: [call(`call_loop${n}`, "look_up_order", { orderId: "A-1042" })] }));
  const { requests } = await withReplay({ exchanges: loop }, () => step5());
  assert.equal(QUESTIONS.length, 3);
  assert.equal(requests.length, RUN_GUARD.maxModelCalls * QUESTIONS.length);
  assert.equal(requests.length, 12);
  assert.equal(lines(log).filter((line) => line === "  stopped: OMEGA_MODEL_CALL_LIMIT, limit 4").length, 3);
});

test("checkpoint 6: the reviewer's amount runs, in the run and through the inbox; a grant covers its own arguments", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await checkpoint("6");
  assert.deepEqual(lines(log), [
    'ran: {"orderId":"A-1043","refunded":60}',
    'the model read: {"approval":"edited","note":"A person changed this call before approving it. The call ran with the arguments below, and they replace what was asked for before. Keep the change: do not undo it and do not ask for the old version again. If it does not fit the rest of the task, say so and ask the person.","reason":"The arm came back scratched: we refund half.","arguments":{"orderId":"A-1043","amount":60},"result":{"orderId":"A-1043","refunded":60}}',
    `agent: ${HALF_REFUND}`,
    "turn 1: issue_refund ok=false: Permission required; queued request <id>.",
    'maria approved <id> with {"orderId":"A-1043","amount":60}',
    'turn 2: issue_refund ok=true: {"orderId":"A-1043","refunded":60}',
    "agent: Your refund was approved: I refunded 60.00 for order A-1043.",
    "approved with           refund 120 again                                refund 100",
    "approve(id)             covered                                         asks again",
    'argumentScope: "any"    covered                                         covered',
    'arguments: amount 60    covered, runs {"orderId":"A-1043","amount":60}  asks again'
  ]);
  const { inTheRun, paidInTheRun } = result as { inTheRun: RunOutput; paidInTheRun: string[] };
  const edited = inTheRun.toolResults.find((call) => call.name === "issue_refund")!;
  assert.deepEqual(edited.metadata?.approval, {
    required: true,
    approved: true,
    argumentsEdited: true,
    changedArgumentKeys: ["amount"],
    reviewerId: "maria"
  });
  assert.deepEqual([...paidInTheRun, ...refundsPaid], ["A-1043 60", "A-1043 60"], "only the reviewer's amount was ever paid");
  assert.equal(issueRefundWithGrants.annotations?.permissions?.[0]?.duration, "session");
});

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));

function omega(args: string[], cwd: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:OMEGA_(?!STORE_KEY$)|.*_API_KEY$)/.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

test("step 6 from the command line: list, approve with --arguments, and the next turn runs the edit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-a-support-agent-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, ".omega", "refund-permissions.json");
  const first = await withReplay({ exchanges: INBOX_TURN_1 }, () => runTurn(provider(), store, "chat-9", "Refund order A-1043 in full, please."));
  assert.equal(first.result.content, QUEUED_ANSWER);
  assert.deepEqual(refundsPaid, [], "nothing is paid while the request waits");

  // The page's commands, run from the directory that holds .omega/.
  const list = omega(["permissions", "list", "--permission-store", ".omega/refund-permissions.json"], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /status=pending tool=issue_refund/);
  assert.match(list.stdout, /permissions=refunds\.over-limit/);
  assert.doesNotMatch(list.stdout, /orderId|amount|A-1043/, "list shows no arguments");
  const listJson = omega(["permissions", "list", "--permission-store", ".omega/refund-permissions.json", "--json"], dir);
  assert.equal(listJson.status, 0, listJson.stderr);
  const listed = JSON.parse(listJson.stdout) as { permissions: { argumentKeys: string[] }[] };
  assert.deepEqual(listed.permissions.map((request) => request.argumentKeys), [["orderId", "amount"]], "--json adds the argument keys");
  assert.doesNotMatch(listJson.stdout, /A-1043|"amount"\s*:/, "and never their values");
  assert.match(readStoreFileSync(store), /"amount":\s*120/, "the file keeps the values, encrypted at rest");
  const id = /perm_req_[\w-]+/.exec(list.stdout)![0];
  const approve = omega([
    "permissions", "approve", id,
    "--permission-store", ".omega/refund-permissions.json",
    "--reviewer", "maria",
    "--reason", "The arm came back scratched: we refund half.",
    "--arguments", '{"orderId":"A-1043","amount":60}'
  ], dir);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /^Status: approved$/m);
  assert.match(approve.stdout, /^Arguments: edited \(orderId, amount\)$/m);

  const second = await withReplay({ exchanges: INBOX_TURN_2 }, () => runTurn(provider(), store, "chat-9", "Any news on my refund for order A-1043?"));
  assert.deepEqual(second.result.toolResults[0]!.content, { orderId: "A-1043", refunded: 60 });
  assert.deepEqual(refundsPaid, ["A-1043 60"]);
});

test("step 6: a session grant covers that conversation only", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-a-support-agent-session-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = join(dir, "refund-permissions.json");
  await withReplay({ exchanges: INBOX_TURN_1 }, () => runTurn(provider(), store, "chat-9", "Refund order A-1043 in full, please."));
  const { controller, approveTool } = openInbox(store);
  const [pending] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(pending!.id, { arguments: { orderId: "A-1043", amount: 60 } });

  const other = [
    turn("o1", { calls: [{ id: "call_o1", name: "issue_refund", arguments: { orderId: "A-1043", amount: 120 } }] }),
    turn("o2", { text: "A manager is reviewing it." }, { toolResultIncludes: ["Permission required; queued request"] })
  ];
  const { result } = await withReplay({ exchanges: other }, () =>
    runAgent(refundAgent(MODELS.openai, { guardrails: GUARDRAILS, tools: [lookUpOrder, issueRefundWithGrants] }), "Refund A-1043.", {
      providers: [provider()],
      approveTool,
      run: { sessionId: "chat-10", userId: "customer-7" },
      ...RUN_GUARD
    })
  );
  assert.equal(result.toolResults[0]!.ok, false, "another conversation queues its own request");
  assert.deepEqual(refundsPaid, []);
});

test("step 6 run twice against one inbox file: each run is a new conversation, so the reviewer is asked again", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const paid: string[] = [];
  await withTempFile((file) =>
    withReplay({ exchanges: [...STEP6, ...STEP6] }, async () => {
      paid.push(...(await step6(undefined, file)).paidInTheRun, ...refundsPaid);
      paid.push(...(await step6(undefined, file)).paidInTheRun, ...refundsPaid);
    })
  );
  const printed = lines(log);
  assert.equal(printed.length, 22);
  assert.deepEqual(printed.slice(11), printed.slice(0, 11), "the second run prints what the first did");
  assert.equal(printed[14], "turn 1: issue_refund ok=false: Permission required; queued request <id>.");
  assert.deepEqual(paid, ["A-1043 60", "A-1043 60", "A-1043 60", "A-1043 60"]);
});

test("step 6: when the policy pays the refund itself, nothing waits for a reviewer and the inbox route stops", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = refund(91, "A-1043", 40, "I refunded 40.00 for order A-1043.");
  const { result } = await withReplay({ exchanges }, () => withTempFile((file) => reviewFromAnInbox(provider(), file)));
  assert.equal("second" in result, false, "no second turn");
  assert.deepEqual(refundsPaid, ["A-1043 40"]);
});

test("step 6: a session grant has no end of its own; it covers its session until it is revoked or expires", async () => {
  const ask = (controller: PermissionController, runId: string, sessionId: string) =>
    controller.resolveToolApproval(
      {
        id: `approval-${runId}`,
        toolName: "issue_refund",
        callId: `call-${runId}`,
        arguments: { orderId: "A-1043", amount: 120 },
        reason: "Refunds move money.",
        annotations: issueRefundWithGrants.annotations!
      },
      { runId, traceId: runId, sessionId, userId: "customer-7", agent: { id: "refunds" } as AgentSpec }
    );
  const controller = new PermissionController(new InMemoryPermissionStore());
  assert.equal((await ask(controller, "run-1", "chat-9")).approved, false, "queued for a reviewer");
  const [request] = await controller.store.listRequests({ status: "pending" });
  await controller.approve(request!.id, { arguments: { orderId: "A-1043", amount: 60 } });
  assert.equal((await ask(controller, "run-2", "chat-9")).approved, true, "a later run of the same conversation");
  assert.equal((await ask(controller, "run-3", "chat-10")).approved, false, "another conversation");
  const [grant] = await controller.store.listGrants({ status: "active" });
  await controller.revokeGrant(grant!.id);
  assert.equal((await ask(controller, "run-4", "chat-9")).approved, false, "a revoked grant covers nothing");

  const expiring = new PermissionController(new InMemoryPermissionStore());
  await ask(expiring, "run-1", "chat-9");
  const [queued] = await expiring.store.listRequests({ status: "pending" });
  await expiring.approve(queued!.id, { expiresAt: "2026-01-01T00:00:00Z" });
  assert.equal((await ask(expiring, "run-2", "chat-9")).approved, false, "nor does one past its expiresAt");
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
});

test("step 6 keyless from the command line: the page's queue, list and approve commands, and what they print", async (t) => {
  // Before `queue` existed, the store the page names was empty for a reader with no key, so there
  // was no request id to approve (the known positive for the page change).
  const empty = mkdtempSync(join(tmpdir(), "guard-a-support-agent-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const none = omega(["permissions", "list", "--permission-store", ".omega/refund-permissions.json"], empty);
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /^Requests: 0$/m);

  t.mock.method(console, "log", () => {});
  assert.deepEqual(await reviewFromTheCli(), [
    "$ node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/guard-a-support-agent/checkpoint.ts queue",
    "issue_refund ok=false: queued in .omega/refund-permissions.json for a reviewer",
    `agent: ${QUEUED_ANSWER}`,
    "$ omega permissions list --permission-store .omega/refund-permissions.json",
    "Tool permission queue: .omega/refund-permissions.json",
    "Requests: 1",
    "- <request-id> status=pending tool=issue_refund run=<run-id> session=chat-<id>",
    "  Refunds move money.",
    "  permissions=refunds.over-limit",
    `$ omega permissions approve <request-id> --permission-store .omega/refund-permissions.json --reviewer maria --reason "The arm came back scratched: we refund half." --arguments '{"orderId":"A-1043","amount":60}'`,
    "Permission: <request-id>",
    "Status: approved",
    "Tool: issue_refund",
    "Reason: The arm came back scratched: we refund half.",
    "Arguments: edited (orderId, amount)",
    "Grants: 1",
    "Store: .omega/refund-permissions.json"
  ]);
  assert.deepEqual(refundsPaid, [], "queueing and approving pay nothing; the next turn runs the edit");
});

test("the page's queue command, spawned as written (with a temporary file), leaves one pending request", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "guard-a-support-agent-queue-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  const command = ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", "examples/docs/tutorials/guard-a-support-agent/checkpoint.ts", "queue"];
  const run = spawnSync(process.execPath, [...command, join(dir, ".omega/refund-permissions.json")], { cwd: repo, encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^issue_refund ok=false: queued in .*\.omega\/refund-permissions\.json for a reviewer$/m);
  const list = omega(["permissions", "list", "--permission-store", ".omega/refund-permissions.json"], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^Requests: 1$/m);
  assert.match(list.stdout, /status=pending tool=issue_refund /);
});

test("step 5: an order that does not exist has nothing left to refund, so a made-up order id is clamped to 0 and refused", async () => {
  // A live Gemini run on 2026-10-08 paid "A-9999 10": the middleware skipped unknown orders and the 50.00 policy approved 10.00.
  const edit = await clampRefunds.beforeTool!({ name: "issue_refund", arguments: { orderId: "A-9999", amount: 10 } } as never, {} as never);
  assert.deepEqual(edit, { arguments: { orderId: "A-9999", amount: 0 } });
  const verdict = await deskPolicy({ toolName: "issue_refund", arguments: { orderId: "A-9999", amount: 0 } } as unknown as ToolApprovalRequest, {} as never);
  assert.equal((verdict as { approved: boolean }).approved, false);
});

test("the page's queue block starts by making OMEGA_STORE_KEY, and the page says to keep it", () => {
  // The preload gives a process with no OMEGA_STORE_KEY a random one, gone when it exits. Without the export the
  // reader's omega commands open the store with another key and fail, and the store can never be read again.
  const page = readFileSync(fileURLToPath(new URL("../../../../docs/public-docs/tutorials/guard-a-support-agent.md", import.meta.url)), "utf8");
  const fences = [...page.matchAll(/^```bash\n([\s\S]*?)^```$/gmu)];
  const fence = fences.find((match) => (match[1] ?? "").includes("guard-a-support-agent/checkpoint.ts queue"));
  assert.ok(fence?.index !== undefined, "the page has the queue block");
  const lines = (fence[1] ?? "").split("\n");
  assert.equal(lines[0], "export OMEGA_STORE_KEY=$(openssl rand -base64 32)", "the block's first line makes the key");
  assert.match(lines[1] ?? "", /^node --import tsx --import \.\/examples\/docs\/_shared\/preload\.ts /u, "the preload command comes after it");
  assert.ok(lines.some((line) => line.startsWith("omega permissions ")), "the omega commands are in the same block");
  const before = page.slice(page.lastIndexOf("```", fence.index - 1) + 3, fence.index);
  assert.match(before, /OMEGA_STORE_KEY/u, "the text before the block names the key");
  assert.match(before, /\bkeep\b/iu, "the text before the block says to keep the key");
});
