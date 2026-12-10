// Recorded model turns for the wide_research tool example: the lead asks for a sweep over three
// vendors and a width of 50, which the tool clamps to 32; each item is answered; the lead answers.
import { lastUserText, type ModelRequestView, type ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";

const SHIPS: Record<string, string> = { Acme: "yes, 3-5 days", Bolt: "no", Cobalt: "yes, 7 days" };

export function responder(items = ["Acme", "Bolt", "Cobalt"]) {
  return (view: ModelRequestView): ReplyOptions => {
    if (view.tools.includes("wide_research")) {
      if (view.toolResults.length === 0) {
        const args = { items, instruction: "Does this vendor ship to Portugal?", concurrency: 50 };
        return { toolCalls: [{ id: "call_01", name: "wide_research", arguments: args }] };
      }
      return { text: "Acme: yes (3-5 days). Bolt: no. Cobalt: yes (7 days)." };
    }
    const vendor = /Item: (\w+)$/.exec(lastUserText(view))?.[1] ?? "";
    const answer = SHIPS[vendor];
    if (answer === undefined) throw new Error(`no recorded turn for item: ${vendor}`);
    return { text: `${vendor}: ${answer}` };
  };
}
