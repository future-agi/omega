// The command behind "Check that it works" on "Approve tool calls from a web UI": start the server,
// then play the browser twice: approve one refund, refuse another. It prints what the browser
// receives and sends, then the tool results the model was shown. The model's turns are recorded
// OpenAI responses, so no key and no network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import type { AddressInfo } from "node:net";
import { MODELS } from "../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { chat, createApprovalServer, type Approval } from "./approve-tool-calls-from-a-web-ui.ts";

export const APPROVED_REPLY = "Done: order A-7 is refunded, $30.";
export const REFUSED_REPLY = "I could not refund order B-9: a manager has to approve it.";
export const REFUSAL = "Over the $100 limit: a manager must approve.";

const refundCall = (id: string, orderId: string, amountUsd: number) =>
  replyExchange(MODELS.openai, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "refund_order", arguments: { orderId, amountUsd } }]
  }, { tools: ["refund_order"] });

export const fixture: ReplayFixture = {
  exchanges: [
    refundCall("01", "A-7", 30),
    replyExchange(MODELS.openai, { id: "02", text: APPROVED_REPLY }, { toolResultIncludes: ['"refundedUsd":30'] }),
    refundCall("03", "B-9", 500),
    replyExchange(MODELS.openai, { id: "04", text: REFUSED_REPLY }, { toolResultIncludes: [REFUSAL] })
  ]
};

/** The reviewer in this check: approve up to $100, refuse the rest. */
export async function reviewer(approval: Approval) {
  return Number(approval.arguments.amountUsd) <= 100
    ? { approved: true }
    : { approved: false, reason: REFUSAL };
}

export async function main() {
  const lines: string[] = [];
  const { requests } = await withReplay(fixture, async () => {
    const server = createApprovalServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const show = (event: string, data: unknown) => {
      const shown = event === "approval" ? { ...(data as Approval), id: "<id>" } : data;
      lines.push(`browser <- ${event} ${JSON.stringify(shown)}`);
    };
    const review = async (approval: Approval) => {
      const decision = await reviewer(approval);
      lines.push(`browser -> POST /approvals/<id> ${JSON.stringify(decision)}`);
      return decision;
    };
    try {
      lines.push("$ ask: Refund order A-7, it arrived broken.");
      await chat(base, "Refund order A-7, it arrived broken.", review, show);
      lines.push("$ ask: Refund order B-9.");
      await chat(base, "Refund order B-9.", review, show);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
  lines.push("tool results the model saw:");
  for (const request of requests) {
    for (const result of request.view.toolResults) lines.push(`  ${result.output}`);
  }
  for (const line of lines) console.log(line);
  return { lines, requests };
}

if (process.argv[1] === import.meta.filename) await main();
