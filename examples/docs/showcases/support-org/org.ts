// One app for the whole support org: every agent on one runtime, with one memory store, one refund
// desk and one trace. The desk on top keeps each conversation in a file, so a restarted process
// picks it up where the last one stopped.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  InMemoryTraceSink,
  createOmega,
  type MemoryStore,
  type Message,
  type ModelProvider,
  type OmegaApp
} from "@omega/core";
import { BILLING_INSTRUCTIONS, supportAgents } from "./agents.ts";
import { WORKSPACE } from "./memory.ts";
import type { RefundDesk } from "./refunds.ts";

export interface OrgParts {
  readonly provider: ModelProvider;
  readonly memory: MemoryStore;
  readonly refunds: RefundDesk;
  readonly trace?: InMemoryTraceSink;
  readonly billingInstructions?: string;
}

export function createSupportOrg(parts: OrgParts) {
  const instructions = parts.billingInstructions ?? BILLING_INSTRUCTIONS;
  const agents = supportAgents(parts.provider.id, instructions);
  return createOmega({
    providers: [parts.provider],
    agents: Object.values(agents), // (1)
    memory: parts.memory, // (2)
    approveTool: parts.refunds.approveTool, // (3)
    trace: parts.trace ?? new InMemoryTraceSink() // (4)
  });
}

/** What the desk keeps per conversation: the agent that has it, and every message so far. */
interface Conversation {
  readonly agentId: string;
  readonly history: Message[];
}

export const HELD_REPLY = "A person from our security team will reply here shortly.";

export function createDesk(org: OmegaApp, conversationsFile: string) {
  const load = (): Record<string, Conversation> =>
    existsSync(conversationsFile) ? JSON.parse(readFileSync(conversationsFile, "utf8")) : {};

  async function reply(conversationId: string, customerId: string, message: string) {
    const saved = load()[conversationId];
    const result = await org.run(saved?.agentId ?? "triage", message, {
      sessionId: conversationId, // (5)
      userId: customerId,
      workspaceId: WORKSPACE,
      history: saved?.history ?? [],
      maxHandoffs: 1 // (6)
    });
    const history = result.messages.filter((message) => message.role !== "system");
    const conversation = { agentId: result.agentId, history }; // (7)
    writeFileSync(conversationsFile, JSON.stringify({ ...load(), [conversationId]: conversation }));
    const held = result.metadata?.handoffBlocked !== undefined;
    const text = held ? HELD_REPLY : String(result.content);
    return { result, text, earlier: saved?.history.length ?? 0 };
  }

  return { reply };
}
