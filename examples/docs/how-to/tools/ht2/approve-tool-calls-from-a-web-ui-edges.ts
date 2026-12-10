// The command behind the edge cases on "Approve tool calls from a web UI": a timeout, a page closed
// mid-wait, an unknown id, a second decision on the same id. It drives the page's exported
// createApprovalServer and readEvents on 127.0.0.1 against recorded OpenAI responses, so no key and
// no network are needed. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/tools/ht2/approve-tool-calls-from-a-web-ui-edges.ts
import type { AddressInfo } from "node:net";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { createApprovalServer } from "../../deploy/hd/approve-tool-calls-from-a-web-ui.ts";
import { readEvents } from "../../deploy/hd/stream-events-to-a-browser.ts";

const refundCall = (id: string, orderId: string) =>
  replyExchange(MODELS.openai, {
    id, toolCalls: [{ id: `call_${id}`, name: "refund_order", arguments: { orderId, amountUsd: 10 } }]
  });

async function listen(timeoutMs?: number) {
  const server = createApprovalServer(timeoutMs);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const post = (base: string, path: string, body: string, signal?: AbortSignal) =>
  fetch(`${base}${path}`, { method: "POST", body, ...(signal === undefined ? {} : { signal }) });

export async function main() {
  const lines: string[] = [];
  const originalError = console.error;
  console.error = () => {}; // the aborted run is logged by the server; keep the output to the checks
  try {
    // 1. Nobody answers before the timeout.
    let timeoutSeen = "";
    {
      const { base, close } = await listen(50);
      try {
        const { requests } = await withReplay(
          [{ exchanges: [refundCall("01", "D-4"), replyExchange(MODELS.openai, { id: "02", text: "No answer." })] }],
          async () => {
            const kinds: string[] = [];
            for await (const { event } of readEvents(await post(base, "/chat", '{"message":"Refund D-4."}'))) kinds.push(event);
            lines.push(`timeout 50 ms: events ${kinds.join(", ")}`);
          }
        );
        timeoutSeen = requests[1]!.view.toolResults[0]!.output;
        lines.push(`  the model read ${timeoutSeen}`);
      } finally { await close(); }
    }
    // 2. The browser closes the page while the approval waits, then 3. an unknown id, 4. a second decision.
    {
      const { base, close } = await listen();
      try {
        await withReplay([{ exchanges: [refundCall("11", "E-2")] }], async () => {
          const page = new AbortController();
          const first = (await readEvents(await post(base, "/chat", '{"message":"Refund E-2."}', page.signal)).next()).value!;
          const id = (first.data as { id: string }).id;
          page.abort();
          let status = 0;
          for (let i = 0; i < 50 && status !== 404; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            status = (await post(base, `/approvals/${id}`, '{"approved":true}')).status;
          }
          lines.push(`page closed, then POST /approvals/<id>: ${status}`);
        });
        lines.push(`POST /approvals/approval_unknown: ${(await post(base, "/approvals/approval_unknown", '{"approved":true}')).status}`);
        await withReplay(
          [{ exchanges: [refundCall("21", "F-5"), replyExchange(MODELS.openai, { id: "22", text: "Refunded." })] }],
          async () => {
            const events = readEvents(await post(base, "/chat", '{"message":"Refund F-5."}'));
            const id = ((await events.next()).value!.data as { id: string }).id;
            lines.push(`first decision: ${(await post(base, `/approvals/${id}`, '{"approved":true}')).status}`);
            lines.push(`second decision on the same id: ${(await post(base, `/approvals/${id}`, '{"approved":true}')).status}`);
            for await (const _ of events) { /* drain */ }
          }
        );
      } finally { await close(); }
    }
  } finally {
    console.error = originalError;
  }
  for (const line of lines) console.log(line);
  return { lines };
}

if (process.argv[1] === import.meta.filename) await main();
