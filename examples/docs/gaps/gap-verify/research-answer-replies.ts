// The recorded turns of the research-answer example. The model searches twice with the same query,
// reads the guard's notice and opens one page, answers, is refused by the source check, opens a page
// on a second site and answers again. Each turn is chosen from what the request shows.
import type { ModelRequestView, ReplyOptions } from "@omega/core/testing";

export const MODEL = "openai:gpt-4o-mini";
const QUERY = { query: "Aster X2 maximum payload" };

export function responder(answer = "2.4") {
  return (view: ModelRequestView): ReplyOptions => {
    const seen = (text: string) => view.messages.some((message) => message.text.includes(text));
    const turn = view.toolResults.length;
    const call = (id: string, name: string, args: Record<string, unknown>): ReplyOptions =>
      ({ toolCalls: [{ id, name, arguments: args }] });
    if (turn === 0) return call("c1", "web_search", QUERY);
    if (turn === 1) return call("c2", "web_search", QUERY);
    if (turn === 2 && seen("[tool convergence guard]")) {
      return call("c3", "web_fetch", { url: "https://aster.example/x2" });
    }
    if (turn === 3 && !seen("[source-diversity check]")) return { text: answer };
    if (turn === 3) return call("c4", "web_fetch", { url: "https://dronereview.example/aster-x2" });
    if (turn === 4) return { text: answer };
    throw new Error(`no recorded turn after ${turn} tool results`);
  };
}
