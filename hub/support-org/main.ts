// A support org on one runtime. Triage routes each message; billing refunds within a limit and asks for a
// person above it; a security report is held for a human. Each conversation lives in a file, so a
// restarted process still knows it is held. With no key scripted models play the agents.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, tool, type Message, type ModelProvider, type ModelRequest, type ToolApprovalHandler } from "@omega/core";
import { isLive, lastToolOutputs, liveOrScripted } from "@omega/core/testing";

export const REFUND_LIMIT_USD = 50;
const INVOICES: Record<string, { customer: string; amountUsd: number; item: string }> = {
  "INV-2002": { customer: "ada", amountUsd: 19, item: "Pro plan, charged twice" },
  "INV-3001": { customer: "grace", amountUsd: 240, item: "Annual plan" }
};
export const refunds: string[] = [];
export const calls = { n: 0 };
/** Model calls so far: the budgeted live model counts its own, the scripted one bumps `calls`. */
const used = (provider: ModelProvider) => (isLive() ? (provider as unknown as { calls: number }).calls : calls.n);

const routeTool = tool({
  name: "route",
  description: "Hand the conversation to a specialist: billing or security.",
  inputSchema: { to: { type: "string", enum: ["billing", "security"] } },
  execute: ({ to }: { to: string }) => ({ to })
});
const lookupInvoice = tool({
  name: "lookup_invoice",
  description: "Look an invoice up by id.",
  inputSchema: { invoiceId: "string" },
  annotations: { readOnly: true },
  execute: ({ invoiceId }: { invoiceId: string }) => (INVOICES[invoiceId] ? { invoiceId, ...INVOICES[invoiceId] } : { invoiceId, error: "No such invoice." })
});
const refund = tool({
  name: "refund",
  description: "Refund an invoice in full.",
  inputSchema: { invoiceId: "string" },
  annotations: { risk: "high", approval: { mode: "always", reason: "Refunds move money." } },
  execute: ({ invoiceId }: { invoiceId: string }) => {
    refunds.push(invoiceId);
    return { invoiceId, refunded: true, amountUsd: INVOICES[invoiceId]?.amountUsd ?? 0 };
  }
});

/** The refund desk: up to the limit a refund is approved at once, above it a person must decide. */
export const refundDesk: ToolApprovalHandler = (request) => {
  const amount = INVOICES[String(request.arguments.invoiceId)]?.amountUsd ?? Infinity;
  return amount <= REFUND_LIMIT_USD
    ? { approved: true, reviewerId: "refund-desk" }
    : { approved: false, reason: `Refunds over $${REFUND_LIMIT_USD} need a person to approve them.`, reviewerId: "refund-desk" };
};

const text = (request: ModelRequest) => String(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

/** One scripted model for the three agents: it reads its own instructions to know which one it plays. */
export function createModel(): ModelProvider {
  const respond = (request: ModelRequest) => {
    calls.n += 1;
    const system = request.messages.filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
    const said = text(request);
    const [result] = lastToolOutputs<any>(request);
    if (system.includes("You are triage")) return result ? { content: "Routed." } : { content: "", toolCalls: [{ id: "r", name: "route", arguments: { to: /logged in|hacked|password|stolen/i.test(said) ? "security" : "billing" } }] };
    const invoice = /INV-\d+/.exec(said)?.[0] ?? "INV-2002";
    if (!result) return { content: "", toolCalls: [{ id: "l", name: "lookup_invoice", arguments: { invoiceId: invoice } }] };
    if (result.output?.customer !== undefined) return { content: "", toolCalls: [{ id: "f", name: "refund", arguments: { invoiceId: invoice } }] };
    if (result.output?.approval === "rejected") return { content: `I cannot refund ${invoice} myself. ${result.output.reason} I have passed it to a person, who will reply within a day.` };
    return { content: `Done: I refunded $${result.output?.result?.amountUsd ?? result.output?.amountUsd} for ${invoice}.` };
  };
  return liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 30), scripted: { id: "scripted-support", turns: Array.from({ length: 60 }, () => respond) } });
}

interface Conversation { owner: string; history: Message[] }
export const HELD_REPLY = "A person from our security team will reply here shortly.";

export function createDesk(file: string, provider: ModelProvider = createModel()) {
  const load = (): Record<string, Conversation> => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {});
  return async function reply(conversationId: string, message: string) {
    const all = load();
    const saved = all[conversationId];
    if (saved?.owner === "human") return { agent: "human", text: HELD_REPLY, modelCalls: 0 };
    const before = used(provider);
    let owner = saved?.owner;
    if (!owner) {
      const triage = await runAgent({ name: "Triage", instructions: "You are triage. Route every message to billing or security with the route tool.", model: provider.id, tools: [routeTool] }, message, { providers: [provider], maxTurns: 2 });
      owner = String((triage.toolResults.find((entry) => entry.name === "route")?.content as { to?: string } | undefined)?.to ?? "billing");
    }
    if (owner === "security") {
      all[conversationId] = { owner: "human", history: [] };
      writeFileSync(file, JSON.stringify(all));
      return { agent: "security", text: HELD_REPLY, modelCalls: used(provider) - before };
    }
    const result = await runAgent({ name: "Billing", instructions: "You are billing support. Look invoices up and refund them with the tools; if a refund is refused, say a person will follow up.", model: provider.id, tools: [lookupInvoice, refund] }, message, { providers: [provider], approveTool: refundDesk, run: { history: saved?.history ?? [] }, maxTurns: 6 });
    all[conversationId] = { owner: "billing", history: result.messages.filter((m) => m.role !== "system") };
    writeFileSync(file, JSON.stringify(all));
    return { agent: "billing", text: String(result.content), modelCalls: used(provider) - before };
  };
}

export async function demo(file = join(mkdtempSync(join(tmpdir(), "support-org-")), "conversations.json")) {
  const lines: string[] = [];
  const say = async (desk: ReturnType<typeof createDesk>, id: string, who: string, message: string) => {
    const answer = await desk(id, message);
    lines.push(`${who}: ${message}`, `  ${answer.agent} (${answer.modelCalls} model calls): ${answer.text}`);
    return answer;
  };
  let desk = createDesk(file);
  await say(desk, "c1", "ada", "I was charged twice, please refund INV-2002.");
  await say(desk, "c2", "grace", "Please refund my annual plan, INV-3001.");
  await say(desk, "c3", "mallory", "Someone logged in as me from another country.");
  lines.push("-- the process restarts; the conversations are read from the file --");
  desk = createDesk(file);
  await say(desk, "c3", "mallory", "Hello? Is anyone there?");
  lines.push(`refunds issued: ${refunds.join(", ")}`);
  return { lines, file };
}

if (process.argv[1] === import.meta.filename) for (const line of (await demo()).lines) console.log(line);
