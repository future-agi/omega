// The model turns the README's invoice example runs against, answered by content because the three
// extractors run at once (see ../how-to/multi-agent/hma1/routed-replay.ts). A scripted model plays
// every extractor; the tree, the tool, the check and the budget are real.
//
// The script: an extractor first calls read_invoice for each invoice its task names, then lists the
// line items it read in those invoices' text. Its one mistake is mechanical: it stops reading an
// invoice at a "Subtotal" line, so it drops INV-2's delivery charge, unless a rejection it was given
// names that invoice's own total. A rejection of the whole batch names only the batch total, so the
// batch fails twice; split up, INV-2's rejection names $1,230.00 and its retry lists the delivery.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";
import { idsIn, invoiceTotal, usd } from "./invoice-tree-data.ts";

export const EXTRACTOR_INSTRUCTIONS = "Read the invoices, then list every line item as `- item: $amount`.";

const parse = (output: string): unknown => {
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
};

/** The `- item: $amount` lines an extractor writes for one invoice text it read. */
function itemsOf(invoice: string, toldItsTotal: boolean): string[] {
  const items: string[] = [];
  for (const line of invoice.split("\n").slice(1)) {
    const match = /^(.+?)\s{2,}(\$[\d,]+\.\d{2})$/.exec(line);
    if (match === null || match[1] === "Total due") continue;
    if (match[1] === "Subtotal") {
      if (toldItsTotal) continue;
      break;
    }
    items.push(`- ${match[1]}: ${match[2]}`);
  }
  return items;
}

/** A careless extractor: it answers from the invoices it read, but stops at a subtotal unless told. */
export function carelessExtractor(view: ModelRequestView): ReplyOptions {
  if (view.system !== EXTRACTOR_INSTRUCTIONS) {
    throw new Error(`no scripted reply for system prompt: ${view.system.slice(0, 80)}`);
  }
  const ask = lastUserText(view);
  const [goal = "", rejection = ""] = ask.split("\nRejected: ");
  if (view.toolResults.length === 0) {
    const toolCalls = idsIn(goal).map((id) => ({ id: `call_read_${id}`, name: "read_invoice", arguments: { id } }));
    return { toolCalls };
  }
  const invoices = view.toolResults.map((result) => String(parse(result.output)));
  const lines = invoices.flatMap((invoice) => {
    const id = idsIn(invoice)[0] ?? "";
    return itemsOf(invoice, rejection.endsWith(`expected ${usd(invoiceTotal(id))}`));
  });
  return { text: lines.join("\n") };
}

/** An extractor that reads to the end of every invoice: the batch passes on its first attempt. */
export function carefulExtractor(view: ModelRequestView): ReplyOptions {
  if (view.toolResults.length === 0) return carelessExtractor(view);
  const invoices = view.toolResults.map((result) => String(parse(result.output)));
  return { text: invoices.flatMap((invoice) => itemsOf(invoice, true)).join("\n") };
}

/** An extractor that never lists the delivery charge, whatever it is told. */
export function stubbornExtractor(view: ModelRequestView): ReplyOptions {
  if (view.toolResults.length === 0) return carelessExtractor(view);
  const invoices = view.toolResults.map((result) => String(parse(result.output)));
  return { text: invoices.flatMap((invoice) => itemsOf(invoice, false)).join("\n") };
}
