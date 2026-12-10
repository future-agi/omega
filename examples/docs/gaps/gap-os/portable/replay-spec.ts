// Builds replay-spec.json, the input `omega portable replay` reads: one wire contract, and the same
// question recorded over two transport families (a WebRTC room and an HTTP call), each with a proof
// receipt. Run it to print the spec; the test checks the committed file matches it.
import {
  createOmegaEncodingCodecDescriptor,
  createOmegaEvidenceProofReceipt,
  createOmegaTransportBinding,
  createOmegaWireContract,
  type InteractionTrace
} from "@omega/core";

const at = (second: number) => `2026-09-27T09:00:${String(second).padStart(2, "0")}.000Z`;

function trace(id: string, protocol: string, timestamp: string): InteractionTrace {
  const user = { id: `${id}-user`, kind: "human" as const, agentId: "user", name: "User" };
  const agent = { id: `${id}-agent`, kind: "agent" as const, agentId: "desk", name: "Order desk" };
  return {
    id: `trace-${id}`,
    endpoints: [{ ...user, transports: [protocol] }, { ...agent, transports: [protocol] }],
    events: [{
      id: `event-${id}`,
      kind: "agent.message.sent",
      timestamp,
      message: {
        id: `message-${id}`,
        from: user,
        to: agent,
        intent: "request",
        content: "Where is order 1841?",
        timestamp
      }
    }],
    startedAt: timestamp
  };
}

function proof(id: string) {
  return createOmegaEvidenceProofReceipt({
    generatedAt: at(30),
    surface: "order-desk-replay",
    subject: { kind: "agent_run", id },
    checks: [{ id: "semantic_output", status: "passed", assertions: ["Same order status."] }],
    metrics: { assertions: 1 }
  });
}

export async function main() {
  const shared = {
    capabilities: ["agent_message", "proof_receipt"] as const,
    supportedEncodings: ["json"] as const
  };
  const spec = {
    id: "order-desk-replay",
    releaseId: "order-desk@1.4.0",
    generatedAt: at(40),
    requireProofReceiptEquality: true,
    wireContract: createOmegaWireContract({
      id: "order-desk-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: [...shared.capabilities],
      requiredModalities: ["text"],
      supportedEncodings: [...shared.supportedEncodings]
    }),
    codecs: [createOmegaEncodingCodecDescriptor({ id: "order-desk-json", encoding: "json" })],
    cases: [
      {
        id: "room",
        transportBinding: createOmegaTransportBinding({
          id: "order-desk-room", family: "continuous_duplex", transportProtocol: "webrtc",
          capabilities: [...shared.capabilities, "duplex"], modalities: ["text", "audio"],
          supportedEncodings: [...shared.supportedEncodings]
        }),
        trace: trace("room", "webrtc", at(1)),
        proofReceipt: proof("room-run")
      },
      {
        id: "http",
        transportBinding: createOmegaTransportBinding({
          id: "order-desk-http", family: "discrete_invocation", transportProtocol: "http",
          capabilities: [...shared.capabilities], modalities: ["text"],
          supportedEncodings: [...shared.supportedEncodings]
        }),
        trace: trace("http", "http", at(11)),
        proofReceipt: proof("http-run")
      }
    ]
  };
  if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(spec, null, 2));
  return spec;
}

if (process.argv[1] === import.meta.filename) await main();
