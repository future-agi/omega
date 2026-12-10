import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAgentEndpoint,
  createOmegaPortableTraceReplayCaseFromRealtimeDriver,
  createOmegaTransportBinding,
  createOmegaWireContract,
  runOmegaPortableTraceReplay,
  type AgentSpec,
  type InteractionTrace,
  type JsonObject,
  type OmegaPortableTraceReplayCaseExecution,
  type OmegaPortableTraceReplayCaseSpec,
  type OmegaPortableTraceReplayExecutorContext,
  type OmegaPortableTraceReplayRealtimeDriver,
  type OmegaPortableTraceReplayRealtimeDriverRun,
  type OmegaTransportBinding,
  type RealtimeEvent
} from "@omega/core";
import {
  createOmegaRealtimeSessionPortableReplayDriver,
  OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL
} from "./index.js";

const replayAgent: AgentSpec = {
  id: "portable-replay-order-agent",
  name: "Portable Replay Order Agent",
  instructions: "Preserve provider-neutral realtime replay order.",
  model: "unused-provider-neutral-model",
  modalities: ["text"],
  sandbox: { mode: "none" }
};

const replayTexts: readonly [string, string, string] = [
  "operator channel opened",
  "transcript final delta",
  "system routing note"
] as const;

describe("omega-realtime-session-portable-replay-driver/v0", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("proves equal-timestamp source ordering and normalized trace equality", async () => {
    vi.useFakeTimers();

    const capturedRuns: Array<{
      readonly caseId: string;
      readonly timestamp: string;
      readonly run: OmegaPortableTraceReplayRealtimeDriverRun;
    }> = [];
    const capturedTraces: Array<{
      readonly caseId: string;
      readonly trace: InteractionTrace;
    }> = [];
    const wireContract = createOmegaWireContract({
      id: "realtime-portable-replay-order-wire",
      primitiveKinds: ["agent_message", "proof_receipt"],
      requiredCapabilities: ["agent_message", "trace_export", "proof_receipt"],
      requiredModalities: ["text"],
      supportedEncodings: ["json"],
      evidenceRefs: ["schema:realtime-portable-replay-order"]
    });
    const roomBinding = transportBinding({
      id: "realtime-portable-replay-order-room",
      family: "continuous_duplex",
      transportProtocol: "websocket",
      evidenceRefs: ["binding:realtime-portable-replay-room"]
    });
    const streamBinding = transportBinding({
      id: "realtime-portable-replay-order-stream",
      family: "event_stream",
      transportProtocol: "sse",
      evidenceRefs: ["binding:realtime-portable-replay-stream"]
    });
    const sessionEndpoint = createAgentEndpoint({
      id: "human:portable-replay-operator",
      kind: "human",
      name: "Portable Replay Operator"
    });
    const agentEndpoint = createAgentEndpoint({
      id: "agent:portable-replay-order-agent",
      kind: "agent",
      agentId: replayAgent.id,
      name: replayAgent.name
    });
    const roomCase = captureTraceCase(
      createOmegaPortableTraceReplayCaseFromRealtimeDriver({
        id: "room-equal-timestamp-source-order",
        transportBinding: roomBinding,
        driver: fixedClockDriver({
          driver: replayDriver("room"),
          timestamp: "2026-06-09T00:00:00.000Z",
          capturedRuns
        }),
        sessionId: "rt_portable_replay_source_order",
        sessionEndpoint,
        agentEndpoint,
        traceId: "trace_portable_replay_order_room",
        executionMetadata: { providerClock: "room-clock" }
      }),
      capturedTraces
    );
    const streamCase = captureTraceCase(
      createOmegaPortableTraceReplayCaseFromRealtimeDriver({
        id: "stream-equal-timestamp-source-order",
        transportBinding: streamBinding,
        driver: fixedClockDriver({
          driver: replayDriver("stream"),
          timestamp: "2026-06-09T00:00:10.000Z",
          capturedRuns
        }),
        sessionId: "rt_portable_replay_source_order",
        sessionEndpoint,
        agentEndpoint,
        traceId: "trace_portable_replay_order_stream",
        executionMetadata: { providerClock: "stream-clock" }
      }),
      capturedTraces
    );

    const replay = await runOmegaPortableTraceReplay({
      wireContract,
      releaseId: "realtime-portable-replay-order-release",
      generatedAt: "2026-06-09T00:01:00.000Z",
      requireProofReceiptEquality: true,
      cases: [roomCase, streamCase]
    });

    expect(replay.status).toBe("passed");
    expect(replay.equalityReceipt.metrics).toMatchObject({
      transportFamilies: 2,
      semanticTraceEqual: true,
      proofReceiptEqual: true
    });
    expect(replay.equalityReceipt.checks.find((check) => check.id === "semantic_trace_equality")).toMatchObject({
      status: "passed",
      metadata: expect.objectContaining({
        semanticTraceFingerprints: [expect.any(String)]
      })
    });
    expect(uniqueDefined(replay.cases.map((item) => item.semanticTraceFingerprint))).toHaveLength(1);
    expect(capturedRuns).toHaveLength(2);
    expect(capturedTraces).toHaveLength(2);

    const roomRun = capturedRuns.find((item) => item.caseId === "room-equal-timestamp-source-order");
    const streamRun = capturedRuns.find((item) => item.caseId === "stream-equal-timestamp-source-order");
    expect(roomRun).toBeDefined();
    expect(streamRun).toBeDefined();
    expect(roomRun!.run.metadata).toMatchObject({
      protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL
    });
    expect(streamRun!.run.metadata).toMatchObject({
      protocol: OMEGA_REALTIME_SESSION_PORTABLE_REPLAY_DRIVER_PROTOCOL
    });
    expect(uniqueDefined(roomRun!.run.events.map((event) => event.timestamp))).toEqual(["2026-06-09T00:00:00.000Z"]);
    expect(uniqueDefined(streamRun!.run.events.map((event) => event.timestamp))).toEqual(["2026-06-09T00:00:10.000Z"]);
    expect(appendSources(roomRun!.run.events)).toEqual(["frontend", "transport", "system"]);
    expect(appendTexts(roomRun!.run.events)).toEqual(replayTexts);
    expect(appendTexts(streamRun!.run.events)).toEqual(replayTexts);
    expect(appendPartMetadata(roomRun!.run.events)[0]).toMatchObject({
      fixtureProviderPacket: "room-frontend"
    });
    expect(appendPartMetadata(streamRun!.run.events)[0]).toMatchObject({
      fixtureProviderPacket: "stream-frontend"
    });

    expect(traceTexts(capturedTraces.find((item) => item.caseId === "room-equal-timestamp-source-order")!.trace)).toEqual(replayTexts);
    expect(traceTexts(capturedTraces.find((item) => item.caseId === "stream-equal-timestamp-source-order")!.trace)).toEqual(replayTexts);
    expect(replay.evidenceRefs).toEqual(expect.arrayContaining([
      "schema:realtime-portable-replay-order",
      "binding:realtime-portable-replay-room",
      "binding:realtime-portable-replay-stream",
      "portable-live-driver:portable-replay-equal-timestamp-source-order",
      "realtime-session:rt_portable_replay_source_order:events"
    ]));
  });
});

function replayDriver(variant: "room" | "stream"): OmegaPortableTraceReplayRealtimeDriver {
  return createOmegaRealtimeSessionPortableReplayDriver({
    id: "portable-replay-equal-timestamp-source-order",
    agent: replayAgent,
    recordingMode: "content",
    metadata: {
      fixtureVariant: variant,
      operationalTransportStamp: `${variant}-transport-metadata`
    },
    steps: [
      {
        kind: "append_input",
        source: "frontend",
        input: textPart(replayTexts[0], variant, "frontend"),
        metadata: { providerEnvelope: `${variant}-frontend-envelope` }
      },
      {
        kind: "append_input",
        source: "transport",
        input: textPart(replayTexts[1], variant, "transport"),
        metadata: { providerEnvelope: `${variant}-transport-envelope` }
      },
      {
        kind: "append_input",
        source: "system",
        input: textPart(replayTexts[2], variant, "system"),
        metadata: { providerEnvelope: `${variant}-system-envelope` }
      }
    ],
    closeReason: `${variant}-portable-replay-complete`,
    evidenceRefs: [`driver-fixture:${variant}`],
    proofReceipt: {
      generatedAt: "2026-06-09T00:02:00.000Z",
      metadata: {
        fixtureVariant: variant
      }
    }
  });
}

function fixedClockDriver(input: {
  readonly driver: OmegaPortableTraceReplayRealtimeDriver;
  readonly timestamp: string;
  readonly capturedRuns: Array<{
    readonly caseId: string;
    readonly timestamp: string;
    readonly run: OmegaPortableTraceReplayRealtimeDriverRun;
  }>;
}): OmegaPortableTraceReplayRealtimeDriver {
  return {
    id: input.driver.id,
    evidenceRefs: input.driver.evidenceRefs,
    async run(driverInput, context) {
      vi.setSystemTime(input.timestamp);
      const run = await input.driver.run(driverInput, context);
      input.capturedRuns.push({ caseId: context.caseId, timestamp: input.timestamp, run });
      return run;
    }
  };
}

function captureTraceCase(
  spec: OmegaPortableTraceReplayCaseSpec,
  capturedTraces: Array<{ readonly caseId: string; readonly trace: InteractionTrace }>
): OmegaPortableTraceReplayCaseSpec {
  return {
    ...spec,
    async execute(context: OmegaPortableTraceReplayExecutorContext): Promise<OmegaPortableTraceReplayCaseExecution> {
      const execution = await spec.execute(context);
      capturedTraces.push({ caseId: spec.id, trace: execution.trace });
      return execution;
    }
  };
}

function transportBinding(input: {
  readonly id: string;
  readonly family: "continuous_duplex" | "event_stream";
  readonly transportProtocol: string;
  readonly evidenceRefs: readonly string[];
}): OmegaTransportBinding {
  return createOmegaTransportBinding({
    id: input.id,
    family: input.family,
    transportProtocol: input.transportProtocol,
    capabilities: ["agent_message", "trace_export", "proof_receipt", "ordered_delivery"],
    modalities: ["text"],
    supportedEncodings: ["json"],
    evidenceRefs: input.evidenceRefs
  });
}

function textPart(text: string, variant: "room" | "stream", source: "frontend" | "transport" | "system"): JsonObject {
  return {
    type: "text",
    text,
    metadata: {
      fixtureProviderPacket: `${variant}-${source}`,
      providerTimestamp: variant === "room" ? "2026-06-09T00:00:00.000Z" : "2026-06-09T00:00:10.000Z"
    }
  };
}

function appendSources(events: readonly RealtimeEvent[]): string[] {
  return appendEvents(events).map((event) => stringValue(event.data.source));
}

function appendTexts(events: readonly RealtimeEvent[]): string[] {
  return appendEvents(events).map((event) => stringValue(objectValue(event.data.part)?.text));
}

function appendPartMetadata(events: readonly RealtimeEvent[]): JsonObject[] {
  return appendEvents(events).map((event) => objectValue(objectValue(event.data.part)?.metadata) ?? {});
}

function appendEvents(events: readonly RealtimeEvent[]): RealtimeEvent[] {
  return events.filter((event) => event.kind === "realtime.input.appended");
}

function traceTexts(trace: InteractionTrace): string[] {
  return trace.events.flatMap((event) => {
    const content = event.message?.content;
    if (!Array.isArray(content)) {
      return typeof content === "string" ? [content] : [];
    }
    return content.flatMap((part) => {
      const item = objectValue(part);
      const text = stringValue(item?.text);
      return text === undefined ? [] : [text];
    });
  });
}

function uniqueDefined<T>(items: readonly (T | undefined)[]): T[] {
  const seen = new Set<T>();
  const output: T[] = [];
  for (const item of items) {
    if (item === undefined || seen.has(item)) {
      continue;
    }
    seen.add(item);
    output.push(item);
  }
  return output;
}

function objectValue(value: unknown): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}
