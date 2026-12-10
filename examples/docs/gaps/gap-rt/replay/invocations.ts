// Replay: the same agent-to-agent call over HTTP and over a message queue. Each case turns a
// recorded runtime adapter invocation into an interaction trace; the same replay can also be kept
// as a JSON artifact and run again later.
import {
  createAgentEndpoint,
  createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation,
  createOmegaTransportBinding,
  createOmegaWireContract,
  runOmegaPortableTraceReplay,
  runOmegaPortableTraceReplayFromArtifactSpec,
  type JsonObject,
  type OmegaRuntimeAdapterInvocation
} from "@omega/core";

export async function main() {
  const invocation: OmegaRuntimeAdapterInvocation = { // (1)
    id: "inv-301",
    adapterId: "billing-agent",
    operation: "agent_run",
    objective: "Refund order 88.",
    status: "succeeded",
    conversationId: "refund-88",
    input: "Refund order 88.",
    output: "Refund of 42.50 issued."
  };
  const omega = createAgentEndpoint({ id: "agent:omega", kind: "agent", name: "Omega" });
  const billing = createAgentEndpoint({
    id: "agent:billing",
    kind: "remote_agent",
    name: "Billing"
  });
  const binding = (id: string, family: "discrete_invocation" | "message_bus", protocol: string) =>
    createOmegaTransportBinding({
      id,
      family,
      transportProtocol: protocol,
      capabilities: ["agent_task", "agent_message", "trace_export"],
      modalities: ["text"]
    });
  const http = binding("billing-http", "discrete_invocation", "http");
  const queue = binding("billing-queue", "message_bus", "amqp");
  const wireContract = createOmegaWireContract({
    id: "billing-v1",
    primitiveKinds: ["agent_task", "agent_message"],
    requiredCapabilities: ["agent_task", "agent_message"] // (2)
  });

  const run = await runOmegaPortableTraceReplay({
    wireContract,
    releaseId: "billing-2026-09",
    cases: [http, queue].map((transportBinding) =>
      createOmegaPortableTraceReplayCaseFromRuntimeAdapterInvocation({
        id: transportBinding.transportProtocol,
        transportBinding,
        invocation,
        local: omega,
        remote: billing
      })
    )
  });
  const { status, passedCases, requiredCases, matrix } = run;
  console.log(`in code: ${status}, ${passedCases}/${requiredCases} cases, matrix ${matrix.status}`);

  const artifact = JSON.parse(JSON.stringify({ // (3)
    id: "billing-replay",
    releaseId: "billing-2026-09",
    wireContract,
    cases: [http, queue].map((transportBinding) => ({
      id: transportBinding.transportProtocol,
      transportBinding,
      runtimeAdapterInvocation: invocation,
      localEndpoint: omega,
      remoteEndpoint: billing
    }))
  })) as JsonObject;
  const again = await runOmegaPortableTraceReplayFromArtifactSpec(artifact);
  const traces = (r: typeof run) => r.cases.map((c) => c.semanticTraceFingerprint).join();
  console.log(`from the artifact: ${again.status}, same traces: ${traces(again) === traces(run)}`);
  return { run, again };
}

if (process.argv[1] === import.meta.filename) await main();
