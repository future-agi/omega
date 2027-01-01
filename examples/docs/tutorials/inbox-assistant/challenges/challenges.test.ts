// The solutions to the challenges of "Build an inbox assistant that asks before it sends".
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createProviderFromModel, FilePermissionStore } from "@future-agi/omega-core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { permissionStore, reply } from "../03-ask-before-sending.ts";
import { runStore } from "../04-wait-for-the-reply.ts";
import { openMailbox } from "../mailbox.ts";
import { omega } from "../checkpoint.ts";
import { REPLY_TO_ANA, SEND_ASK, SEND_TOOLS, SENT_ANSWER, STEP3_ASK } from "../replies.ts";
import { askUnlessInternal, isInternal, main as internal } from "./01-send-internal-mail.ts";
import { main as sendThenWaitMain, sendThenWait } from "./02-wait-after-sending.ts";

const provider = () => createProviderFromModel(MODELS.openai);
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "inbox-assistant-challenges-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const TO_LEE = { threadId: "t-5", to: "lee@sam-co.example", subject: "Re: Slides for Friday", body: "Hi Lee, they are in the team drive. Sam" };

test("challenge 1: mail to your own domain is sent unasked; nothing is queued", async (t) => {
  const dir = tempDir();
  t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODELS.openai, { id: "c1", toolCalls: [{ id: "c1_read", name: "read_email", arguments: { emailId: "e-5" } }] }, { tools: SEND_TOOLS }),
    replyExchange(MODELS.openai, { id: "c2", toolCalls: [{ id: "c1_send", name: "send_email", arguments: TO_LEE }] }, { toolResultIncludes: ["Can you send me the slides"] }),
    replyExchange(MODELS.openai, { id: "c3", text: "I sent Lee the answer." }, { toolResultIncludes: ['"sent":true'] })
  ];
  const { result } = await withReplay({ exchanges }, () => internal(provider(), dir));
  assert.equal(result.status, "answered");
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [TO_LEE]);
  const list = omega(["permissions", "list", "--permission-store", permissionStore(dir)], dir);
  assert.match(list.stdout, /^Requests: 0$/m);
});

test("challenge 1: mail to anyone else still waits for approval", async () => {
  const dir = tempDir();
  const { result } = await withReplay({ exchanges: STEP3_ASK }, () =>
    reply(dir, provider(), "t-3", SEND_ASK, askUnlessInternal(dir, "sam-co.example"))
  );
  assert.equal(result.status, "waiting");
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), []);
});

test("challenge 1: a list of addresses is not internal mail: it waits, even with one address inside", async () => {
  const dir = tempDir();
  const toTwo = { ...TO_LEE, to: "eve@evil.example,lee@sam-co.example" };
  const exchanges = [
    replyExchange(MODELS.openai, { id: "l1", toolCalls: [{ id: "l1_send", name: "send_email", arguments: toTwo }] }, { tools: SEND_TOOLS })
  ];
  const { result } = await withReplay({ exchanges }, () =>
    reply(dir, provider(), "t-5", "Reply to Lee and copy Eve.", askUnlessInternal(dir, "sam-co.example"))
  );
  assert.equal(result.status, "waiting");
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [], "nothing went out unasked");
  const queued = await new FilePermissionStore(permissionStore(dir)).listRequests({ status: "pending" });
  assert.deepEqual(queued.map((request) => request.arguments), [toTwo]);
  assert.equal(isInternal("lee@sam-co.example", "sam-co.example"), true);
  assert.equal(isInternal("Lee@Sam-Co.example", "sam-co.example"), true);
  for (const to of [
    "eve@evil.example,lee@sam-co.example",
    "eve@evil.example; lee@sam-co.example",
    "Lee <lee@sam-co.example>",
    "lee@sam-co.example.evil.example",
    "eve,lee@sam-co.example",
    "@sam-co.example"
  ]) {
    assert.equal(isInternal(to, "sam-co.example"), false, to);
  }
});

test("challenge 2: an approved send parks its thread for the answer; a rejected one does not", async (t) => {
  const dir = tempDir();
  t.mock.method(console, "log", () => {});
  const { result: asked } = await withReplay({ exchanges: STEP3_ASK }, () => reply(dir, provider(), "t-3", SEND_ASK));
  const id = (asked as { requestId: string }).requestId;
  assert.equal(omega(["permissions", "approve", id, "--permission-store", permissionStore(dir)], dir).status, 0);
  const { result: parked } = await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "w1", text: SENT_ANSWER }, { toolResultIncludes: ['"sent":true'] })] },
    () => sendThenWait(dir, provider())
  );
  assert.deepEqual(parked.map((record) => record.status), ["waiting"]);
  assert.deepEqual((await runStore(dir).list("waiting")).map((record) => (record.input.input as { threadId: string }).threadId), ["t-3"]);
  assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [REPLY_TO_ANA]);

  const other = tempDir();
  const { result: again } = await withReplay({ exchanges: STEP3_ASK }, () => reply(other, provider(), "t-3", SEND_ASK));
  const otherId = (again as { requestId: string }).requestId;
  assert.equal(omega(["permissions", "reject", otherId, "--permission-store", permissionStore(other)], other).status, 0);
  await withReplay(
    { exchanges: [replyExchange(MODELS.openai, { id: "w2", text: "I did not send it." }, { toolResultIncludes: ['"approval":"rejected"'] })] },
    () => sendThenWaitMain(provider(), other)
  );
  assert.deepEqual(await runStore(other).list("waiting"), [], "a rejected send leaves nothing waiting");
});
