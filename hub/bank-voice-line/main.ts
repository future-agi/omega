// A bank phone line: voice turn = speech to text, agent, text to speech. Block-card waits for the
// caller to confirm out loud. With no key a scripted model plays the agent and a stand-in plays speech.
import { runAgent, runOmegaVoiceTurn, tool, type ToolApprovalHandler } from "@omega/core";
import { lastToolOutputs, liveOrScripted } from "@omega/core/testing";
import { recordUtterance, standInSpeech } from "./speech.ts";

const ACCOUNT = { holder: "Maya", balanceUsd: 1284.5, cardBlocked: false };

export const checkBalance = tool({
  name: "check_balance",
  description: "The caller's current balance in dollars.",
  inputSchema: {},
  annotations: { readOnly: true },
  execute: () => ({ balanceUsd: ACCOUNT.balanceUsd })
});

export const blockCard = tool({
  name: "block_card",
  description: "Block the caller's card. The caller must confirm out loud first.",
  inputSchema: {},
  annotations: { destructive: true, approval: { mode: "always", reason: "Blocking a card stops every payment." } },
  execute: () => {
    ACCOUNT.cardBlocked = true;
    return { blocked: true };
  }
});

function createModel() {
  const call = (id: string, name: string) => ({ content: "", toolCalls: [{ id, name, arguments: {} }] });
  const respond = (request: { messages: { role: string; content: unknown }[] }) => {
    const said = String(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "").toLowerCase();
    const [result] = lastToolOutputs<{ balanceUsd?: number; blocked?: boolean; approval?: string }>(request as never);
    if (result === undefined) return /block|stolen|lost/.test(said) ? call("c-block", "block_card") : call("c-balance", "check_balance");
    if (result.output.approval === "rejected") return { content: "Okay, I left your card as it is." };
    if (result.output.blocked) return { content: "Your card is blocked. A new one will arrive in five days." };
    return { content: `Your balance is $${Number(result.output.balanceUsd).toFixed(2)}.` };
  };
  return liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 8), scripted: { id: "scripted-phone-agent", turns: Array.from({ length: 12 }, () => respond) } });
}

/** One call: the caller's words, whether they confirmed, and an optional interruption. */
export async function takeCall(words: string, { confirms = "", interruptAfterHearing = false } = {}) {
  const speech = standInSpeech();
  const model = createModel();
  const interrupt = new AbortController();
  const approveTool: ToolApprovalHandler = () =>
    /\byes\b/i.test(confirms) ? { approved: true, reviewerId: "caller" } : { approved: false, reason: "The caller did not confirm.", reviewerId: "caller" };
  try {
    const turn = await runOmegaVoiceTurn({
      speech,
      audio: recordUtterance(words),
      signal: interrupt.signal,
      run: async (transcript, { signal }) => {
        if (interruptAfterHearing) interrupt.abort(new Error("the caller started talking"));
        const result = await runAgent(
          { name: "Phone agent", instructions: "You answer a bank's phone line in one short sentence. Use check_balance for balances and block_card to block a card.", model: model.id, tools: [checkBalance, blockCard] },
          transcript,
          { providers: [model], approveTool, ...(signal ? { run: { signal } } : {}) }
        );
        return String(result.content);
      }
    });
    return { heard: turn.transcript, said: turn.responseText, cancelled: false, spoken: speech.spoken };
  } catch (error) {
    return { heard: words, said: "", cancelled: true, spoken: speech.spoken, reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function demo() {
  const lines: string[] = [];
  const calls: [string, Parameters<typeof takeCall>[1]][] = [
    ["What is my balance?", {}],
    ["My card was stolen, please block it.", { confirms: "yes, block it" }],
    ["Block my card.", { interruptAfterHearing: true }]
  ];
  for (const [words, options] of calls) {
    const call = await takeCall(words, options);
    lines.push(`caller: ${call.heard}${options?.confirms ? ` ... then says "${options.confirms}"` : ""}`);
    lines.push(call.cancelled ? `line: (the caller interrupted; the turn was cancelled, spoken replies: ${call.spoken.length})` : `line: ${call.said}`);
  }
  lines.push(`card blocked at the end: ${ACCOUNT.cardBlocked}`);
  return lines;
}

export const accountState = () => ({ ...ACCOUNT });
if (process.argv[1] === import.meta.filename) for (const line of await demo()) console.log(line);
