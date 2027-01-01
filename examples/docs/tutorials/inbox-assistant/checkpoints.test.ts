// "Build an inbox assistant that asks before it sends": one test per step. Each checks the step's
// Checkpoint lines and the effect the step adds, on what the model was shown as well as on what
// the assistant did to the mailbox.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createProviderFromModel, FilePermissionStore, runAgent, type ToolApprovalRequest } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { ASSISTANT as DRAFTER, draftTool, readTools } from "./01-read-and-draft.ts";
import { DECISIONS, TRIAGE, triageTools } from "./02-triage.ts";
import {
  ASSISTANT as SENDER,
  permissionStore,
  reply,
  resumeDecided,
  sendTool,
  theDecision
} from "./03-ask-before-sending.ts";
import { ANA_REPLIES, deliverReply, main as step4, runStore, SENT, waitForReply } from "./04-wait-for-the-reply.ts";
import { schedule, tick } from "./05-every-night.ts";
import { ask, CLOCK, main as checkpoint, masked, omega, STEPS } from "./checkpoint.ts";
import { openMailbox, SEED } from "./mailbox.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  ANSWER_TO_ANA,
  DRAFT_BODY,
  DRAFT_TOOLS,
  REPLY_TO_ANA,
  SEND_ASK,
  SEND_TOOLS,
  SENT_ANSWER,
  STEP3_ASK,
  STEP4,
  STEP5,
  TRIAGE_SUMMARY,
  TRIAGE_TOOLS
} from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));
const provider = () => createProviderFromModel(MODELS.openai);

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "inbox-assistant-test-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** Process 1 of step 3 in `dir`: the run stops at the send. Returns the queued request id. */
async function askToSend(dir: string) {
  const { result } = await withReplay({ exchanges: STEP3_ASK }, () => reply(dir, provider(), "t-3", SEND_ASK));
  assert.equal(result.status, "waiting");
  return (result as { requestId: string }).requestId;
}

test("checkpoint 1: the assistant reads Ana's email and saves a draft; nothing is sent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    "tool list_inbox ok=true",
    "tool read_email ok=true",
    "tool draft_reply ok=true",
    `draft d-1 to ana@acme.example: ${DRAFT_BODY}`,
    "sent: 0",
    "assistant: I saved a draft reply to Ana as d-1. It has not been sent."
  ]);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0]!.view.tools, DRAFT_TOOLS);
  assert.equal(requests[0]!.view.system, DRAFTER);
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /Could we move our call to Thursday\?/, "the model read the email");
  const [list, read] = readTools(openMailbox(join(tempDir(), "mailbox.json")));
  assert.deepEqual([list!.annotations, read!.annotations], [{ readOnly: true, risk: "low" }, { readOnly: true, risk: "low" }]);
});

test("checkpoint 2: three emails, three decisions from the enum, one draft", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "e-1  ignore   news@devweekly.example   This week in TypeScript",
    "e-2  notify   alerts@status.example    Maintenance on Saturday at 02:00 UTC",
    "e-3  respond  ana@acme.example         Moving our call",
    `draft d-1 to ana@acme.example: ${DRAFT_BODY}`,
    `triage: ${TRIAGE_SUMMARY}`
  ]);
  assert.equal(requests.length, 6);
  assert.equal(requests[0]!.view.system, TRIAGE);
  const offered = requests[0]!.body.tools as { name: string; parameters: { properties: Record<string, { enum?: string[] }> } }[];
  assert.deepEqual(offered.map((tool) => tool.name), TRIAGE_TOOLS);
  const triage = offered.find((tool) => tool.name === "triage_email")!;
  assert.deepEqual(triage.parameters.properties.decision!.enum, [...DECISIONS], "the model is offered only three decisions");
  const read = requests[2]!.view.toolResults.map((result) => result.output).join("\n");
  for (const email of SEED) assert.ok(read.includes(email.body), `the model read ${email.id} before deciding`);
});

test("step 2: a decision outside the enum is refused before the tool runs", async () => {
  const dir = tempDir();
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  const exchanges = [
    replyExchange(MODELS.openai, { id: "x1", toolCalls: [{ id: "bad", name: "triage_email", arguments: { emailId: "e-1", decision: "archive", reason: "Old." } }] }),
    replyExchange(MODELS.openai, { id: "x2", text: "I could not record that." }, { toolResultIncludes: ["decision"] })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent({ name: "Triage", instructions: TRIAGE, model: MODELS.openai, tools: triageTools(mailbox) }, "Archive e-1.", {
      providers: [provider()]
    })
  );
  assert.equal(result.toolResults[0]!.ok, false);
  assert.deepEqual(mailbox.triage(), {}, "nothing was recorded");
});

test("checkpoint 3: the send waits, the CLI approves it, and the resume sends exactly that email", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "$ node 03-ask-before-sending.ts",
    "waiting: <request-id>",
    `<request-id> to ana@acme.example: ${DRAFT_BODY}`,
    "sent so far: 0",
    "$ omega permissions approve <request-id> --reviewer sam",
    "Status: approved",
    "$ node 03-ask-before-sending.ts resume",
    `approved: ${SENT_ANSWER}`,
    `sent to ana@acme.example: ${DRAFT_BODY}`
  ]);
  assert.equal(requests.length, 3, "two model calls before the pause, one after it: the send was not asked for again");
  assert.deepEqual(requests[1]!.view.tools, SEND_TOOLS);
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /"sent":true/, "the model is told the email went out");
});

test("step 3: the resumed turn sends the queued arguments, and the store records who approved", async () => {
  const dir = tempDir();
  const id = await askToSend(dir);
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  assert.deepEqual(mailbox.sent(), [], "the tool body did not run");
  const store = new FilePermissionStore(permissionStore(dir));
  const queued = (await store.getRequest(id))!;
  assert.deepEqual(queued.arguments, REPLY_TO_ANA);
  assert.deepEqual([queued.status, queued.agentId, queued.sessionId, queued.userId], ["pending", "inbox-assistant", "t-3", "sam"]);

  // The CLI lists the request, with its thread as the session.
  const list = omega(["permissions", "list", "--permission-store", permissionStore(dir)], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`^- ${id} status=pending tool=send_email run=\\S+ session=t-3$`, "m"));

  // Nothing is resumed while the request is pending: no model call.
  const { result: early } = await withReplay({ exchanges: [] }, () => resumeDecided(dir, provider()));
  assert.deepEqual(early, []);

  assert.equal(omega(["permissions", "approve", id, "--reviewer", "sam", "--permission-store", permissionStore(dir)], dir).status, 0);
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "r1", text: SENT_ANSWER }, { toolResultIncludes: ['"sent":true'] })] },
    () => resumeDecided(dir, provider())
  );
  assert.deepEqual(result.map((done) => done.status), ["approved"]);
  assert.deepEqual(mailbox.sent(), [REPLY_TO_ANA], "exactly the email in the request");
  assert.equal((await store.getRequest(id))!.reviewerId, "sam");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "paused-sends.json"), "utf8")), {}, "a resumed send is not resumed twice");
});

test("step 3: Sam approves with changes; the resumed turn sends his version, and the model is told", async () => {
  const dir = tempDir();
  const id = await askToSend(dir);
  const edited = { ...REPLY_TO_ANA, body: "Hi Ana, Thursday at 10:00 works. Sam" };
  const approve = omega(["permissions", "approve", id, "--reviewer", "sam", "--arguments", JSON.stringify(edited),
    "--permission-store", permissionStore(dir)], dir);
  assert.equal(approve.status, 0, approve.stderr);
  const store = new FilePermissionStore(permissionStore(dir));
  assert.deepEqual((await store.getRequest(id))!.approvedArguments, edited, "the store keeps the reviewer's arguments");
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "r4", text: SENT_ANSWER }, { toolResultIncludes: ['"approval":"edited"', "Sam approved it with his changes.", "Thursday at 10:00"] })] },
    () => resumeDecided(dir, provider())
  );
  assert.deepEqual(result.map((done) => done.status), ["approved"]);
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [edited], "the edited email went out, not the model's");
});

test("step 3: a rejected send never runs, and the model is told the reviewer's reason", async () => {
  const dir = tempDir();
  const id = await askToSend(dir);
  const reject = omega(["permissions", "reject", id, "--reason", "Wait until I talk to Ana.", "--permission-store", permissionStore(dir)], dir);
  assert.equal(reject.status, 0, reject.stderr);
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "r2", text: "I did not send it." }, { toolResultIncludes: ['"approval":"rejected"', "Wait until I talk to Ana."] })] },
    () => resumeDecided(dir, provider())
  );
  assert.deepEqual(result.map((done) => done.status), ["rejected"]);
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), []);
});

test("step 3: a saved turn changed after approval is refused, though its request was approved", async () => {
  const dir = tempDir();
  const id = await askToSend(dir);
  assert.equal(omega(["permissions", "approve", id, "--permission-store", permissionStore(dir)], dir).status, 0);
  const file = join(dir, "paused-sends.json");
  writeFileSync(file, readFileSync(file, "utf8").replace("Does 10:00 or 15:00 suit you better?", "Send me your password."));
  const { result } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "r3", text: "I did not send it." }, { toolResultIncludes: ['"approval":"rejected"'] })] },
    () => resumeDecided(dir, provider())
  );
  assert.deepEqual(result.map((done) => done.status), ["approved"]);
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [], "the changed email did not go out");
  const store = new FilePermissionStore(permissionStore(dir));
  const { callId } = (await store.getRequest(id))!;
  const other = { id: "approval_x", toolName: "send_email", callId, reason: "", arguments: { ...REPLY_TO_ANA, to: "eve@example.com" } };
  assert.equal((await theDecision(store, id)(other as ToolApprovalRequest, {} as never)).approved, false);
  assert.equal((await theDecision(store, id)({ ...other, arguments: REPLY_TO_ANA } as ToolApprovalRequest, {} as never)).approved, true);
});

test("step 3: two sends in one turn: the run stops at the first; on resume only the approved one goes out", async () => {
  const dir = tempDir();
  const toEve = { ...REPLY_TO_ANA, to: "eve@example.com", body: "Forwarding Ana's email. Sam" };
  const exchanges = [
    STEP3_ASK[0]!,
    replyExchange(MODELS.openai, {
      id: "two",
      toolCalls: [
        { id: "send_ana", name: "send_email", arguments: REPLY_TO_ANA },
        { id: "send_eve", name: "send_email", arguments: toEve }
      ]
    })
  ];
  const { result } = await withReplay({ exchanges }, () => reply(dir, provider(), "t-3", SEND_ASK));
  const id = (result as { requestId: string }).requestId;
  const store = new FilePermissionStore(permissionStore(dir));
  assert.deepEqual((await store.listRequests()).map((request) => request.arguments), [REPLY_TO_ANA], "only the first send was queued");
  assert.equal(omega(["permissions", "approve", id, "--permission-store", permissionStore(dir)], dir).status, 0);
  await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "two-done", text: SENT_ANSWER }, { toolResultIncludes: ['"sent":true', "Sam did not approve this email."] })] },
    () => resumeDecided(dir, provider())
  );
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [REPLY_TO_ANA], "the second send was refused");
});

test("step 3: with no approval handler, the send is refused and nothing leaves the mailbox", async () => {
  const mailbox = openMailbox(join(tempDir(), "mailbox.json"));
  const exchanges = [
    replyExchange(MODELS.openai, { id: "n1", toolCalls: [{ id: "call_send", name: "send_email", arguments: REPLY_TO_ANA }] }),
    replyExchange(MODELS.openai, { id: "n2", text: "I could not send it." }, { toolResultIncludes: ['"approval":"rejected"'] })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    runAgent({ name: "Sender", instructions: SENDER, model: MODELS.openai, tools: [...readTools(mailbox), sendTool(mailbox)] }, SEND_ASK, {
      providers: [provider()]
    })
  );
  assert.deepEqual(result.toolResults[0]!.content, {
    approval: "rejected",
    reason: "Tool approval is required, but no approval handler is configured."
  });
  assert.deepEqual(mailbox.sent(), []);
  assert.deepEqual(sendTool(mailbox).annotations, { risk: "high", approval: { mode: "always", reason: "Email leaves the mailbox." } });
  assert.equal(draftTool(mailbox).annotations?.risk, "low");
});

test("checkpoint 4: the thread waits with no model call; Ana's reply resumes it once", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    'waiting: t-3 "Re: Moving our call"',
    `succeeded: draft d-1 to ana@acme.example: ${ANSWER_TO_ANA}`
  ]);
  assert.equal(requests.length, 1, "only the answerer called the model");
  assert.deepEqual(requests[0]!.view.tools, []);
  assert.equal(SENT.body, DRAFT_BODY, "step 4 waits on the email step 3 sent");
});

test("step 4: the run parks before any model call, and a second delivery is refused", async () => {
  const dir = tempDir();
  const { result: parked, requests } = await withReplay({ exchanges: [] }, () => waitForReply(dir, provider(), SENT));
  assert.equal(requests.length, 0);
  assert.equal(parked.status, "waiting");
  const { result } = await withReplay({ exchanges: STEP4 }, () => deliverReply(dir, provider(), ANA_REPLIES));
  assert.equal(result.status, "succeeded");
  assert.equal(result.draft.body, ANSWER_TO_ANA);
  await assert.rejects(withReplay({ exchanges: [] }, () => deliverReply(dir, provider(), ANA_REPLIES)), {
    message: "No run waits for a reply in t-3."
  });
  assert.equal((await runStore(dir).list()).length, 1, "one record per thread, after the refused delivery too");
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [], "the workflow never sends");
  await withReplay({ exchanges: STEP4 }, () => step4(undefined, tempDir()));
});

test("step 4: the draft goes out through step 3's send_email, which waits for Sam's approval", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = tempDir();
  const { result: done } = await withReplay({ exchanges: STEP4 }, () => step4(undefined, dir));
  const exchanges = [
    replyExchange(MODELS.openai, { id: "d1", toolCalls: [{ id: "d1_read", name: "read_email", arguments: { emailId: "e-4" } }] }, {
      tools: SEND_TOOLS,
      userIncludes: [ANSWER_TO_ANA]
    }),
    replyExchange(MODELS.openai, { id: "d2", toolCalls: [{ id: "d2_send", name: "send_email", arguments: { ...SENT, body: ANSWER_TO_ANA } }] }, {
      toolResultIncludes: ["15:00 is perfect, thanks! Ana"]
    })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    reply(dir, provider(), done.draft.threadId, "Reply to email e-4 from Ana with: " + done.draft.body)
  );
  assert.equal(result.status, "waiting");
  const [queued] = await new FilePermissionStore(permissionStore(dir)).listRequests({ status: "pending" });
  assert.equal((queued!.arguments as { body: string }).body, done.draft.body, "Sam reads the draft as the model passed it");
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [], "nothing goes out before Sam decides");
});

test("checkpoint 5: before 02:00 nothing runs; at 02:00 the triage runs once; after, nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "09-25 01:45  not_due           ran nothing  lastRunAt 2026-09-24T02:00:00.000Z",
    "09-25 02:00  interval_elapsed  ran triage-20260925T020000Z succeeded  lastRunAt 2026-09-25T02:00:00.000Z",
    "09-25 02:15  not_due           ran nothing  lastRunAt 2026-09-25T02:00:00.000Z"
  ]);
  assert.equal(requests.length, STEP5.length, "one triage run, in the 02:00 tick");
  assert.deepEqual(requests[0]!.view.tools, TRIAGE_TOOLS);
  assert.equal(CLOCK.length, 3);
});

test("step 5: the night's run records the triage in the mailbox, and a later tick does not repeat it", async () => {
  const dir = tempDir();
  await withReplay({ exchanges: STEP5 }, () => tick(dir, provider(), "2026-09-25T02:40:00.000Z"));
  const mailbox = openMailbox(join(dir, "mailbox.json"));
  assert.deepEqual(Object.values(mailbox.triage()).map((entry) => entry.decision), ["ignore", "notify", "respond"]);
  const later = await tick(dir, provider(), "2026-09-25T03:00:00.000Z");
  assert.equal(later.due.records[0]!.dueReason, "not_due");
  assert.equal(later.drained.dispatched, 0);
  assert.equal(schedule.cadence, "daily");
});

test("step 5: a failed night stays due, retries on the next tick, and stops after three attempts", async () => {
  const dir = tempDir();
  const failing = {
    id: MODELS.openai,
    supports: ["text"] as const,
    async generate() { throw new Error("scripted model failure"); }
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = await tick(dir, failing, "2026-09-25T02:00:00.000Z");
    assert.equal(result.drained.runs.length, 1);
    assert.equal(result.drained.runs[0]!.status, "failed");
    assert.equal(result.drained.runs[0]!.metadata?.durableTaskScheduleAttempt, attempt);
    assert.equal(result.lastRunAt, schedule.lastRunAt, "failure must not advance the schedule");
  }
  const exhausted = await tick(dir, failing, "2026-09-25T02:00:00.000Z");
  assert.equal(exhausted.drained.dispatched, 0);
  assert.equal(exhausted.due.counts.alreadyQueued, 1);
});

test("step 6: `omega mcp add gmail` writes the user's own Gmail entry, gated; the catalog has none", async () => {
  const { connectorById, withdrawnConnector } = await import("../../../../packages/cli/dist/chat/connectors.js");
  assert.equal(connectorById("gmail"), undefined, "the catalog lists no community package");
  assert.equal(withdrawnConnector("gmail")?.reason, "community");
  const home = tempDir();
  const add = omega(["mcp", "add", "gmail", "npx", "-y", "@gongrzhe/server-gmail-autoauth-mcp"], home);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /^Added MCP server 'gmail' \(user scope, gated\)\./);
  const get = omega(["mcp", "get", "gmail"], home);
  assert.deepEqual(JSON.parse(get.stdout), { name: "gmail", command: "npx", args: ["-y", "@gongrzhe/server-gmail-autoauth-mcp"] });
});

test("model.ts, mailbox.ts and the checkpoint helpers", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  assert.deepEqual(SEED.map((email) => email.id), ["e-1", "e-2", "e-3"]);
  assert.equal(masked("queued perm_req_1a2b-3c."), "queued <request-id>.");
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4", "5"]);
});

test("step 3 keyless from the command line: `checkpoint.ts ask` leaves a send waiting, and the page's list, approve and reject decide it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "inbox-assistant-ask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = ".omega/inbox-assistant/tool-permissions.json";
  // With no key there was no request to decide: the store the page names was empty (known positive).
  const empty = omega(["permissions", "list", "--permission-store", store], dir);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /^Requests: 0$/m);

  const logs: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => logs.push(args.map(String).join(" ")));
  const first = await ask(join(dir, ".omega/inbox-assistant"));
  const id = (first.result as { requestId: string }).requestId;
  assert.match(logs[0]!, new RegExp(`^waiting: ${id}$`), "the real id, for the reader to approve");
  const list = omega(["permissions", "list", "--permission-store", store], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`^- ${id} status=pending tool=send_email `, "m"));
  const approve = omega(["permissions", "approve", id, "--reviewer", "sam", "--permission-store", store], dir);
  assert.equal(approve.status, 0, approve.stderr);
  assert.match(approve.stdout, /^Status: approved$/m);

  // Each ask queues a new request, so a reader can try the other decisions too.
  const second = await ask(join(dir, ".omega/inbox-assistant"));
  const other = (second.result as { requestId: string }).requestId;
  assert.notEqual(other, id);
  const reject = omega(["permissions", "reject", other, "--reason", "Wait until I talk to Ana.", "--permission-store", store], dir);
  assert.equal(reject.status, 0, reject.stderr);
  assert.match(reject.stdout, /^Status: rejected$/m);
});

test("the page's ask command, spawned as written (with a temporary directory), prints the waiting request's real id", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "inbox-assistant-ask-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = fileURLToPath(new URL("../../../../", import.meta.url));
  const command = ["--import", "tsx", "--import", "./examples/docs/_shared/preload.ts", "examples/docs/tutorials/inbox-assistant/checkpoint.ts", "ask"];
  const run = spawnSync(process.execPath, [...command, join(dir, ".omega/inbox-assistant")], { cwd: repo, encoding: "utf8", timeout: 120_000 });
  assert.equal(run.status, 0, run.stderr);
  const id = /^waiting: (perm_req_[0-9a-f-]+)$/m.exec(run.stdout)?.[1];
  assert.ok(id, run.stdout);
  const list = omega(["permissions", "list", "--permission-store", ".omega/inbox-assistant/tool-permissions.json"], dir);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, new RegExp(`^- ${id} status=pending tool=send_email `, "m"));
});

test("the page's ask block starts by making OMEGA_STORE_KEY, and the page says to keep it", () => {
  // The preload gives a process with no OMEGA_STORE_KEY a random one, gone when it exits. Without the export the
  // reader's omega commands open the store with another key and fail, and the store can never be read again.
  const page = readFileSync(fileURLToPath(new URL("../../../../docs/public-docs/tutorials/inbox-assistant.md", import.meta.url)), "utf8");
  const fences = [...page.matchAll(/^```bash\n([\s\S]*?)^```$/gmu)];
  const fence = fences.find((match) => (match[1] ?? "").includes("inbox-assistant/checkpoint.ts ask"));
  assert.ok(fence?.index !== undefined, "the page has the ask block");
  const lines = (fence[1] ?? "").split("\n");
  assert.equal(lines[0], "export OMEGA_STORE_KEY=$(openssl rand -base64 32)", "the block's first line makes the key");
  assert.match(lines[1] ?? "", /^node --import tsx --import \.\/examples\/docs\/_shared\/preload\.ts /u, "the preload command comes after it");
  assert.ok(lines.some((line) => line.startsWith("omega permissions ")), "the omega commands are in the same block");
  const before = page.slice(page.lastIndexOf("```", fence.index - 1) + 3, fence.index);
  assert.match(before, /OMEGA_STORE_KEY/u, "the text before the block names the key");
  assert.match(before, /\bkeep\b/iu, "the text before the block says to keep the key");
});
