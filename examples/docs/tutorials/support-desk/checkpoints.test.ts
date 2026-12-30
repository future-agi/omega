// "Build a support desk": one test per step. Each checks the step's Checkpoint lines and the effect
// the step adds, on what the model was shown as well as on what the desk did.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { createProviderFromModel, runAgent, type RunOutput, type ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { billingAgent as firstBilling, lookupOrder, ORDERS } from "./01-look-up-orders.ts";
import { billingAgent, issueRefund, refundPolicy, refundsPaid } from "./02-gate-refunds.ts";
import { triageAgent } from "./03-triage.ts";
import { createSupportDesk, HELD_REPLY, type Conversation } from "./04-remember.ts";
import { main as serve } from "./05-slack.ts";
import { main as checkpoint, STEPS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import { BILLING_TOOLS, handoff, REFUND_REQUEST, REFUNDED, ROUTED_REFUND, STEP2, TAKEOVER, WHEN, WHEN_ANSWER } from "./replies.ts";
import { postAsSlack } from "./slack-fake.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

beforeEach(() => {
  refundsPaid.length = 0;
});

after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("checkpoint 1: billing answers from the order it looked up", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    'tool lookup_order ok=true -> {"orderId":"A-1042","item":"Desk lamp","charges":[42,42],"status":"delivered"}',
    "billing: Yes: order A-1042 was charged twice, 42.00 each time."
  ]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.view.tools, ["lookup_order"]);
  assert.equal(requests[0]!.view.system, firstBilling(MODELS.openai).spec.instructions);
  assert.match(requests[1]!.view.toolResults[0]!.output, /"charges":\[42,42\]/, "the model read the tool's real result");
  assert.equal((result as RunOutput).toolResults[0]!.ok, true);
  assert.deepEqual(lookupOrder.annotations, { readOnly: true, risk: "low" });
  assert.deepEqual(await lookupOrder.execute({ orderId: "A-9" }, {} as never), { orderId: "A-9", error: "No such order." });
});

test("checkpoint 2: the duplicate charge is refunded; the other refund never runs", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "customer: I was charged twice for order A-1042. Please refund the extra charge.",
    '  refunded: {"orderId":"A-1042","refunded":42}',
    "  billing: I refunded the duplicate 42.00 charge on order A-1042.",
    "customer: Please refund order A-1043. I changed my mind.",
    "  refund refused: Only a duplicate charge is refunded automatically. A manager reviews other refunds.",
    "  billing: I can't refund order A-1043 myself: a manager reviews refunds that are not duplicate charges.",
    "refunds paid: A-1042 42"
  ]);
  assert.deepEqual(refundsPaid, ["A-1042 42"], "the refused refund's execute never ran");
  const refused = (result as RunOutput[])[1]!.toolResults.find((call) => call.name === "issue_refund")!;
  assert.deepEqual(refused.content, { approval: "rejected", reason: "Only a duplicate charge is refunded automatically. A manager reviews other refunds." });
  assert.match(requests[5]!.view.toolResults.at(-1)!.output, /"approval":"rejected"/, "the model is told why");
  for (const request of requests) assert.deepEqual(request.view.tools, BILLING_TOOLS);
});

test("step 2: the refund policy approves only a duplicate charge, and no handler means no refund", async () => {
  const ask = (orderId: string, amount: number) => refundPolicy({ toolName: "issue_refund", arguments: { orderId, amount } } as unknown as ToolApprovalRequest, {} as never);
  assert.equal((await ask("A-1042", 42)).approved, true);
  assert.equal((await ask("A-1042", 84)).approved, false);
  assert.equal((await ask("A-1043", 120)).approved, false);
  assert.equal((await ask("A-9999", 1)).approved, false);
  assert.deepEqual(issueRefund.annotations, { risk: "high", approval: { mode: "always", reason: "Refunds move money." } });

  // Without approveTool, a gated call is refused: the gate fails closed.
  const answer = replyExchange(MODELS.openai, { id: "x3", text: "I could not refund it." }, { toolResultIncludes: ['"approval":"rejected"'] });
  const { result } = await withReplay({ exchanges: [...STEP2.slice(0, 2), answer] }, () =>
    runAgent(billingAgent(MODELS.openai), REFUND_REQUEST, { providers: [createProviderFromModel(MODELS.openai)] })
  );
  const refund = result.toolResults.find((call) => call.name === "issue_refund")!;
  assert.deepEqual(refund.content, { approval: "rejected", reason: "Tool approval is required, but no approval handler is configured." });
  assert.deepEqual(refundsPaid, []);
});

test("checkpoint 3: triage routes the refund to billing and holds the takeover", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "customer: I was charged twice for order A-1042. Please refund the extra charge.",
    "  route: triage -> billing",
    "  billing: I refunded the duplicate 42.00 charge on order A-1042.",
    "customer: Someone logged in to my account from another country.",
    "  route: triage",
    "  held for a person: security (Possible account takeover.)"
  ]);
  const offered = requests[0]!.body.tools as { name: string; parameters: { properties: { agent: { enum: string[] } } } }[];
  assert.deepEqual(offered.map((tool) => tool.name), ["ask_agent", "ask_agent_result", "omega_handoff"], "triage has no tools of its own, besides asking the other agents");
  assert.deepEqual(offered.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent.enum, ["billing", "security"]);
  assert.equal(requests[1]!.view.system, billingAgent(MODELS.openai).spec.instructions, "billing runs with its own prompt");
  assert.equal(requests.length, 5, "security's model is never called");
  const [refund, takeover] = result as RunOutput[];
  assert.deepEqual(refund!.metadata?.handoffChain, ["triage", "billing"]);
  assert.deepEqual(refundsPaid, ["A-1042 42"], "the refund policy also governs the routed billing hop");
  assert.equal(takeover!.agentId, "triage");
  assert.deepEqual(takeover!.metadata?.handoffBlocked, {
    toAgentId: "security",
    reason: "Handoff from triage to security requires approval (handoffPolicies requireApproval); app.run does not route it. Supply app.run's approveHandoff callback to review the request and return { approved: boolean }."
  });
  assert.deepEqual(triageAgent(MODELS.openai).spec.handoffPolicies, [{ toAgentId: "security", requireApproval: true }]);
});

test("checkpoint 4: turn 2 goes to billing with turn 1 as history, after a restart", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    `turn 1 (triage -> billing): ${REFUNDED}`,
    `turn 2 (billing): ${WHEN_ANSWER}`,
    "turn 2 sent the model 9 earlier messages"
  ]);
  const second = requests.at(-1)!.view;
  assert.equal(second.system, billingAgent(MODELS.openai).spec.instructions, "the conversation stays with billing");
  assert.deepEqual(second.messages.filter((m) => m.role === "user").map((m) => m.text), [
    REFUND_REQUEST,
    `Continue this task. Handoff context: Duplicate charge on order A-1042.\n\nOriginal request: ${REFUND_REQUEST}`,
    WHEN
  ]);
  assert.equal(requests.length, 5, "turn 2 is one model call: no second handoff");
  assert.equal((result as RunOutput[])[1]!.sessionId, "chat-7");
});

test("step 4: the file keeps each conversation's agent; a held conversation stays at triage", async () => {
  const file = join(tempDir("support-desk-test-"), "conversations.json");
  const provider = () => createProviderFromModel(MODELS.openai);
  const { result } = await withReplay({ exchanges: [handoff("h1", "security", "Takeover.", TAKEOVER)] }, () =>
    createSupportDesk(file, provider()).reply("chat-9", "customer-2", TAKEOVER)
  );
  assert.equal(result.text, HELD_REPLY, "a held route gets a fixed reply, not triage's own words");
  const saved = JSON.parse(readFileSync(file, "utf8")) as Record<string, Conversation>;
  assert.equal(saved["chat-9"]!.agentId, "triage");
  assert.equal(saved["chat-9"]!.history.some((m) => m.role === "system"), false, "no system message is saved");
});

test("checkpoint 5: Slack deliveries are checked, deduplicated and answered through the desk", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    'url check                200 {"challenge":"3eZbrw1aB"}',
    'message from U0CUSTOMER  202 {"ok":true,"status":"accepted"}',
    'the same event again     202 {"ok":true,"status":"accepted"}',
    'message from U0STRANGER  202 {"ok":true,"status":"accepted"}',
    'unsigned request         401 {"ok":false,"reason":"invalid_signature"}',
    "gateway: received U0CUSTOMER",
    "gateway: replied U0CUSTOMER",
    "gateway: received U0CUSTOMER",
    "gateway: duplicate U0CUSTOMER",
    "gateway: received U0STRANGER",
    "gateway: denied U0STRANGER",
    `posted to D0SUPPORT: ${REFUNDED}`
  ]);
  assert.equal(requests.length, ROUTED_REFUND.length, "only the customer's first delivery reached the model");
  assert.equal(STEPS["5"]![0], ROUTED_REFUND);
  assert.deepEqual(refundsPaid, ["A-1042 42"]);
  const { posts } = result as { posts: { authorization: string | undefined }[] };
  assert.deepEqual(posts.map((post) => post.authorization), ["Bearer xoxb-your-bot-token"], "one reply, posted with the bot token");
});

test("step 5: main() serves /slack/events and nothing else", async () => {
  const file = join(tempDir("support-desk-main-"), "data", "conversations.json");
  const server = await serve({ PORT: "0", SUPPORT_DESK_FILE: file, SLACK_SIGNING_SECRET: "s3cret", SLACK_BOT_TOKEN: "xoxb-1" });
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    assert.equal((await fetch(`${base}/other`, { method: "POST" })).status, 404);
    const check = await postAsSlack(`${base}/slack/events`, { type: "url_verification", challenge: "c1" }, "s3cret");
    assert.deepEqual(check, { status: 200, body: { challenge: "c1" } });
    assert.equal((await postAsSlack(`${base}/slack/events`, { type: "url_verification", challenge: "c1" }, "wrong")).status, 401);
    assert.equal(existsSync(join(file, "..")), true, "main() creates the data directory");
  } finally {
    server.close();
  }
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(
    () => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_MODEL: "groq:llama-3.3-70b-versatile" }),
    /OMEGA_LIVE_MODEL=groq:llama-3\.3-70b-versatile needs GROQ_API_KEY\. Set it, or pass another vendor:model id/
  );
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  assert.equal(Object.keys(ORDERS).length, 2);
});
