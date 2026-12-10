// The scripted model turns the memory guide's "After the move" example runs against, in any
// vendor's wire format. Each request is answered from what the model was shown: the last user
// message says which step it is, the tool results say which turn, and the system prompt carries
// the memory the runtime recalled. The answer to Bo's question names only what was recalled.
import { lastUserText, type ModelRequestView, type ReplyOptions, type Responder } from "@omega/core/testing";
import { INSTRUCTIONS, QUESTION } from "./memory-move.ts";

export const FACTS: Readonly<Record<string, readonly string[]>> = {
  acme: ["Invoices go to ap@acme.example.", "Each Acme invoice needs a PO number."],
  globex: ["Invoices go to billing@globex.example.", "Globex pays invoices net 30."]
};
export const SAVED = "Saved both facts.";
export const ERASED = "Done: everything saved about you is erased.";
export const NOT_ERASED = "The privacy desk did not approve the erasure.";

export interface MemoryScript {
  /** The reason the model gives forget. The privacy desk refuses an empty one. */
  readonly forgetReason?: string;
}

function rememberCalls(company: string): ReplyOptions {
  const facts = FACTS[company]!;
  return {
    toolCalls: facts.map((fact, index) => ({ id: `call_${company}_${index}`, name: "remember", arguments: { fact } }))
  };
}

function answerFromMemory(view: ModelRequestView): ReplyOptions {
  const recalled = Object.values(FACTS).flat().filter((fact) => view.system.includes(fact));
  const address = recalled.map((fact) => /go to (\S+)\.$/.exec(fact)?.[1]).find(Boolean);
  return { text: address === undefined ? "I have nothing saved about that." : `Your invoices go to ${address}.` };
}

/** Answers every request of the example's run, on any vendor. Throws on a request it does not expect. */
export function memoryMove(script: MemoryScript = {}): Responder {
  return (view): ReplyOptions => {
    const user = lastUserText(view);
    if (!view.system.startsWith(INSTRUCTIONS)) throw new Error(`unexpected system prompt: ${view.system}`);
    const company = /ap@acme/.test(user) ? "acme" : /billing@globex/.test(user) ? "globex" : undefined;
    if (user.startsWith("Remember:") && company !== undefined) {
      return view.toolResults.length === 0 ? rememberCalls(company) : { text: SAVED };
    }
    if (user === QUESTION) return answerFromMemory(view);
    if (user.startsWith("Forget me")) {
      if (view.toolResults.length === 0) {
        const reason = script.forgetReason ?? "Closing the account.";
        return { toolCalls: [{ id: "call_forget", name: "forget", arguments: { reason } }] };
      }
      return { text: view.toolResults[0]!.output.includes('"erased"') ? ERASED : NOT_ERASED };
    }
    throw new Error(`unexpected request: user=${JSON.stringify(user)}`);
  };
}
