// Run the shop chat.
//   node --import tsx main.ts           play a customer over HTTP, print what the page would show, stop
//   node --import tsx main.ts --serve   keep it running at http://127.0.0.1:8788 (PORT to change)
import type { AddressInfo } from "node:net";
import { createShopServer } from "./server.ts";

export interface StreamedEvent { readonly event: string; readonly data: any }

/** POST /chat and read the event stream to its end; `onEvent` may answer an approval card as it arrives. */
export async function chat(base: string, body: object, onEvent: (event: StreamedEvent) => Promise<void> | void = () => {}): Promise<StreamedEvent[]> {
  const response = await fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) return [{ event: `http ${response.status}`, data: await response.json() }];
  const events: StreamedEvent[] = [];
  let buffer = "";
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    buffer += read.value;
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const [name, data] = buffer.slice(0, end).split("\n");
      buffer = buffer.slice(end + 2);
      const parsed = { event: name!.slice(7), data: JSON.parse(data!.slice(6)) };
      events.push(parsed);
      await onEvent(parsed);
    }
  }
  return events;
}

export async function demo() {
  const server = createShopServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const lines: string[] = [];
    const first = await chat(base, { message: "Where is my order A-1042?" });
    const threadId = first[0]!.data.threadId as string;
    const text = (events: StreamedEvent[]) => events.filter((entry) => entry.event === "delta").map((entry) => entry.data).join("");
    lines.push(`you: Where is my order A-1042?`, `shop: ${text(first)}   (${first.filter((entry) => entry.event === "delta").length} streamed pieces, tools: ${first.filter((e) => e.event === "tool").map((e) => e.data).join(", ")})`);
    const approvals: { tool: string; arguments: unknown }[] = [];
    const cancel = await chat(base, { message: "Please cancel order A-1042.", threadId }, async ({ event, data }) => {
      if (event !== "approval") return;
      approvals.push(data);
      await fetch(`${base}/approvals/${data.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: true, arguments: { ...data.arguments, refundTo: "store_credit" } }) });
    });
    lines.push(
      `you: Please cancel order A-1042.`,
      ...(approvals[0]
        ? [`approval card: ${approvals[0].tool} ${JSON.stringify(approvals[0].arguments)}`, `customer: approve, but refund as store credit`]
        : [`no approval card: the model did not ask to cancel (a live model may answer instead of calling cancel_order)`]),
      `shop: ${text(cancel)}`
    );
    const refused = await chat(base, { message: "Cancel order A-1043 as well.", threadId }, async ({ event, data }) => {
      if (event === "approval") await fetch(`${base}/approvals/${data.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: false }) });
    });
    lines.push(`you: Cancel order A-1043 as well.`, `customer: no`, `shop: ${text(refused)}`);
    const history = (await (await fetch(`${base}/threads/${threadId}`)).json()) as { messages: unknown[] };
    lines.push(`thread ${threadId.length > 0 ? "kept" : "lost"}: ${history.messages.length} messages`);
    return { lines, approvals, cancel, refused };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes("--serve")) {
    const port = Number(process.env.PORT ?? 8788);
    createShopServer().listen(port, "127.0.0.1", () => console.log(`Shop chat is open at http://127.0.0.1:${port} (Ctrl+C to stop)`));
  } else {
    for (const line of (await demo()).lines) console.log(line);
  }
}
