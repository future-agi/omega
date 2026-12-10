// Two days at the support org. On Monday a customer asks for two refunds and reports a break-in;
// one refund waits for a manager, a review team briefs the manager, and the manager approves it
// through the permission store. On Tuesday a new org is built from the same stores, as a restarted
// process would build it: the approved refund is paid, and shipping answers from billing's notes.
// With a real model:
//   OMEGA_LIVE_MODEL=openai:gpt-4o-mini OPENAI_API_KEY=... node --import tsx scenario.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryMemoryStore, type MemoryStore, type ModelProvider } from "@omega/core";
import { liveProvider } from "./live-model.ts";
import { loadHandbook, openOrgMemory } from "./memory.ts";
import { createDesk, createSupportOrg } from "./org.ts";
import { openRefundDesk } from "./refunds.ts";
import { prepareBrief } from "./review-team.ts";
import { refundsPaid } from "./tools.ts";

export interface ScenarioOptions {
  readonly provider: ModelProvider;
  /** Opens the org's memory store. Each process opens it again, as a restart would. */
  readonly openMemory: () => Promise<MemoryStore>;
  /** Where the refund requests and the conversations are kept. */
  readonly dir: string;
}

/** Everything one process of the org needs, built from the stores. */
export async function startOrg(options: ScenarioOptions) {
  const memory = await options.openMemory();
  await loadHandbook(memory);
  const refunds = openRefundDesk(join(options.dir, "refund-requests.json"));
  const org = createSupportOrg({ provider: options.provider, memory, refunds });
  const desk = createDesk(org, join(options.dir, "conversations.json"));
  return { memory, refunds, org, desk };
}

type Desk = Awaited<ReturnType<typeof startOrg>>["desk"];

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

const toolLine = (call: { name: string; ok: boolean; error?: string }) =>
  call.ok ? `${call.name} ok` : `${call.name} refused: ${call.error?.split(". It is queued")[0]}`;

/**
 * One message to the desk, sent as `customerId`, and what happened, as the showcase prints it.
 * `from` is only the name printed before the message.
 */
export async function say(
  desk: Desk,
  conversationId: string,
  customerId: string,
  text: string,
  from = customerId
) {
  console.log(`  ${from}> ${text}`);
  const { result, earlier, text: answer } = await desk.reply(conversationId, customerId, text);
  const chain = (result.metadata?.handoffChain as string[] | undefined) ?? [result.agentId];
  const held = result.metadata?.handoffBlocked as { toAgentId: string } | undefined;
  const note = held ? `, held for a person: ${held.toAgentId}` : "";
  const kept = earlier > 0 ? ` (sent ${count(earlier, "earlier message")})` : "";
  console.log(`    route: ${chain.join(" -> ")}${note}${kept}`);
  const recalled = result.memoriesRecalled ?? [];
  if (recalled.length > 0) {
    const notes = recalled.filter((memory) => memory.tags.includes("case-note")).length;
    const rules = recalled.length - notes;
    console.log(`    recalled: ${count(rules, "handbook rule")}, ${count(notes, "case note")}`);
  }
  const calls = result.toolResults.filter((call) => call.name !== "omega_handoff");
  if (calls.length > 0) console.log(`    tools: ${calls.map(toolLine).join(", ")}`);
  console.log(`    ${result.agentId}> ${answer}`);
  return result;
}

export async function monday(options: ScenarioOptions) {
  const { desk, refunds, org } = await startOrg(options);
  console.log("Monday");
  await say(desk, "chat-1", "ada", "I was charged twice for order A-1042. Please refund it.");
  await say(desk, "chat-2", "ada", "Please refund order A-1043. I changed my mind.");
  await say(desk, "chat-3", "ada", "Someone logged in to my account from another country.");

  const [request] = await refunds.pending(); // (1)
  if (request === undefined) throw new Error("No refund is waiting for a manager.");
  const { members, brief } = await prepareBrief(org, request); // (2)
  console.log(`refund review team: ${members.join(" -> ")}`);
  console.log(`  brief: ${brief}`);
  return { request, brief };
}

/** The manager: approve the queued refund, with the team's brief, through the same store file. */
export async function managerApproves(options: ScenarioOptions, requestId: string, brief: string) {
  const refunds = openRefundDesk(join(options.dir, "refund-requests.json"));
  const { request } = await refunds.approve(requestId, "manager-lee", brief); // (3)
  const { orderId, amount } = request.arguments;
  console.log(`manager-lee approved the refund of ${amount} on ${orderId}`);
}

export async function tuesday(options: ScenarioOptions) {
  const { desk } = await startOrg(options); // (4)
  console.log("Tuesday: a new org over the same stores");
  const approved = "Your manager approved the refund of 120 on order A-1043. Issue it now.";
  await say(desk, "chat-2", "ada", approved, "operator"); // (5)
  const parcel = "Where is my parcel for order A-1044? And did my A-1043 refund go through?";
  await say(desk, "chat-4", "ada", parcel);
  console.log(`refunds paid: ${refundsPaid.join(", ")}`);
}

export async function main(options: ScenarioOptions) {
  const { request, brief } = await monday(options);
  await managerApproves(options, request.id, brief);
  await tuesday(options);
  return { refundsPaid: [...refundsPaid] };
}

if (process.argv[1] === import.meta.filename) {
  const inProcess = new InMemoryMemoryStore(); // without DATABASE_URL, one store for both days
  const openMemory = async () =>
    process.env.DATABASE_URL !== undefined ? openOrgMemory() : inProcess;
  const dir = mkdtempSync(join(tmpdir(), "support-org-"));
  await main({ provider: liveProvider(), openMemory, dir });
}
