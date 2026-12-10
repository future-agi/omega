// One process of the two-processes example, run as its own node process by the output script and
// the test: `node --import tsx --import ./examples/docs/_shared/preload.ts <this> <teach|recall> <dir>`.
// It installs its own scripted model: the model checks the knowledge base first unless a request
// already carries the knowledge-base timeout, which only a recalled memory can put there. After its
// lines it prints one JSON line with what the model was shown, for the test.
import { lastUserText, type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { main as example } from "./two-processes.ts";

export function supportResponder() {
  let calls = 0;
  const call = (name: string, args: Record<string, unknown>): ReplyOptions => {
    calls += 1;
    return { toolCalls: [{ id: `call_${calls}`, name, arguments: args }] };
  };
  return (view: ModelRequestView): ReplyOptions => {
    const orderId = /[A-Z]-\d+/.exec(lastUserText(view))?.[0] ?? "unknown";
    const shown = [view.system, ...view.messages.map((m) => m.text)].join("\n");
    const remembers = shown.includes("knowledge base timed out");
    const done = view.toolResults.map((r) => r.output);
    if (done.some((output) => output.includes("shipped"))) return { text: `Order ${orderId} has shipped.` };
    if (!remembers && done.length === 0) return call("search_kb", { topic: "shipping status" });
    return call("lookup_order", { orderId });
  };
}

export async function main(phase: "teach" | "recall", dir: string) {
  const { result, requests } = await withRoutedReplay("openai:gpt-4o-mini", supportResponder(), () => example(phase, dir));
  console.log(JSON.stringify({ views: requests.map((r) => r.view), stored: result.stored.length }));
  return result;
}

if (process.argv[1] === import.meta.filename) {
  await main(process.argv[2] === "recall" ? "recall" : "teach", process.argv[3] ?? ".");
}
