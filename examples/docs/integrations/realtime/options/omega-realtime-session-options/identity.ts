// OmegaRealtimeSessionOptions: sessionId, userId, workspaceId, metadata, transport, dispatch and
// job. They are recorded when the session starts and carried into every turn's run.
import {
  OmegaRealtimeSession,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createBrowserWebRtcRealtimeTransportDescriptor,
  createProviderFromModel,
  tool
} from "@omega/core";

const whoIsCalling = tool({
  name: "who_is_calling",
  description: "The caller, the workspace and the queue of this call.",
  inputSchema: {},
  execute: (_input: Record<string, never>, context) => ({
    userId: context.userId ?? null,
    workspaceId: context.workspaceId ?? null,
    queue: context.metadata?.queue ?? null,
    turn: context.metadata?.realtimeTurnIndex ?? null
  })
});

export async function main() {
  const session = new OmegaRealtimeSession({
    agent: {
      id: "desk",
      name: "Desk",
      instructions: "Look the caller up, then greet them.",
      model: "openai:gpt-4o-mini",
      tools: ["who_is_calling"]
    },
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(createProviderFromModel("openai:gpt-4o-mini")),
      tools: new ToolRegistry().register(whoIsCalling)
    }),
    sessionId: "call-42", // (1)
    userId: "caller-ana",
    workspaceId: "support-eu",
    metadata: { queue: "billing" }, // (2)
    transport: createBrowserWebRtcRealtimeTransportDescriptor(), // (3)
    dispatch: { id: "dispatch-9", queue: "voice" }, // (4)
    job: { id: "job-3", workerId: "worker-a", attempt: 1 }
  });
  await session.appendInput("Hello?");
  const turn = await session.commitTurn();
  const started = (await session.events())[0]!;
  return { started: started.data, output: turn.output };
}
