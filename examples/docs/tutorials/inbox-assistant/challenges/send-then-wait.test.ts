// Challenge 2 must park the email actually sent by this resumed call, including reviewer edits.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderFromModel } from "@future-agi/omega-core";
import { replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { MODELS } from "../../../_shared/models.ts";
import { permissionController, reply } from "../03-ask-before-sending.ts";
import { runStore } from "../04-wait-for-the-reply.ts";
import { openMailbox, type OutgoingEmail } from "../mailbox.ts";
import { REPLY_TO_ANA, SEND_ASK, SENT_ANSWER, STEP3_ASK } from "../replies.ts";
import { sendThenWait } from "./02-wait-after-sending.ts";

const provider = () => createProviderFromModel(MODELS.openai);
async function ask(dir: string) {
  const { result } = await withReplay({ exchanges: STEP3_ASK }, () => reply(dir, provider(), "t-3", SEND_ASK));
  assert.equal(result.status, "waiting");
  return (result as { requestId: string }).requestId;
}
async function resume(dir: string, sent: boolean) {
  return withReplay({ exchanges: [replyExchange(MODELS.openai,
    { id: "resume", text: sent ? SENT_ANSWER : "I did not send it." },
    { toolResultIncludes: [sent ? '"sent":true' : '"approval":"rejected"'] })] },
  () => sendThenWait(dir, provider()));
}

for (const [label, edit] of [
  ["unedited approval", undefined],
  ["approved body edit", { ...REPLY_TO_ANA, body: "Hi Ana, Thursday at 10:00 works. Sam" }],
  ["approved whole-email edit", { threadId: "t-reviewed", to: "reviewed@example.com", subject: "Reviewed subject", body: "Reviewed question?" }]
] as const) {
  test(`challenge 2: ${label} parks exactly the sent email once`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-park-approved-"));
    try {
      const id = await ask(dir);
      await permissionController(dir).approve(id, { reviewerId: "sam", ...(edit ? { arguments: edit } : {}) });
      const { result: parked } = await resume(dir, true);
      const effective: OutgoingEmail = edit ?? REPLY_TO_ANA;
      assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [effective]);
      assert.deepEqual(parked.map((record) => record.status), ["waiting"]);
      assert.deepEqual(parked.map((record) => record.input.input), [effective]);
      assert.deepEqual((await runStore(dir).list("waiting")).map((record) => record.input.input), [effective]);
      const again = await withReplay({ exchanges: [] }, () => sendThenWait(dir, provider()));
      assert.deepEqual(again.result, []);
      assert.equal(openMailbox(join(dir, "mailbox.json")).sent().length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

for (const decision of ["rejected", "approved-but-refused"] as const) {
  test(`challenge 2: historical matching mail does not park a ${decision} resumed call`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-no-park-history-"));
    try {
      const id = await ask(dir);
      openMailbox(join(dir, "mailbox.json")).send(REPLY_TO_ANA);
      if (decision === "rejected") await permissionController(dir).reject(id);
      else {
        await permissionController(dir).approve(id);
        const file = join(dir, "paused-sends.json");
        writeFileSync(file, readFileSync(file, "utf8").replace(REPLY_TO_ANA.body, "Changed after approval."));
      }
      const { result: parked } = await resume(dir, false);
      assert.deepEqual(parked, []);
      assert.deepEqual(await runStore(dir).list("waiting"), []);
      assert.deepEqual(openMailbox(join(dir, "mailbox.json")).sent(), [REPLY_TO_ANA]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
