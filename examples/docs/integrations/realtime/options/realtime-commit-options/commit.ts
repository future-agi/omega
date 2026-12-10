// RealtimeCommitOptions: metadata for one turn. It is recorded on realtime.turn.committed and
// merged into the turn's run metadata, where tools read it.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createProviderFromModel,
  tool,
  type JsonObject
} from "@omega/core";

const ticketContext = tool({
  name: "ticket_context",
  description: "The ticket and queue this turn belongs to.",
  inputSchema: {},
  execute: (_input: Record<string, never>, context) => ({
    ticketId: context.metadata?.ticketId ?? null,
    queue: context.metadata?.queue ?? null,
    turn: context.metadata?.realtimeTurnIndex ?? null
  })
});

export async function main(turnMetadata: JsonObject = { ticketId: "T-512", queue: "refunds" }) {
  const session = new OmegaRealtimeSession({
    agent: {
      id: "desk",
      name: "Desk",
      instructions: "Look up the ticket, then answer in one sentence.",
      model: "openai:gpt-4o-mini",
      tools: ["ticket_context"]
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
      tools: new ToolRegistry().register(ticketContext)
    }),
    metadata: { queue: "billing" } // (1)
  });
  await session.appendInput("Where is my refund?");
  const turn = await session.commitTurn({ metadata: turnMetadata }); // (2)
  const committed = (await session.events()).find((e) => e.kind === "realtime.turn.committed")!;
  return { recorded: committed.data.metadata, turn };
}

if (process.argv[1] === import.meta.filename) await main();
