// R1-realtime-kits-c: a conformance run whose media_sources gate fails stops there,
// before it uses the binding: it polls no stats, sends no interrupt and runs no probe, and every gate the
// stop kept from running carries metadata.stoppedAt. The kit CLI's text output prints each failed gate and,
// for media_sources, one line per missing source with its kind and how to bind one. One case per property.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
  type RealtimeRoomMediaKind,
  type RealtimeTransportCapabilities
} from "@omega/core";
import * as adapter from "./index.js";
import { realtimeProviderKitCli } from "./cli.js";

class NoModel implements ModelProvider {
  readonly id = "no-model";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("the conformance kit never runs a turn");
  }
}

const NONE: RealtimeTransportCapabilities = {
  audio: false, video: false, text: false, data: false, duplex: false, browserClient: false, serverWorkers: false,
  telephony: false, recording: false, ingress: false, egress: false, handoff: false, interruptionSignals: false
};
const config: adapter.OmegaRealtimeAdapterConfig = {
  id: "stop-desk",
  runtimes: ["server"],
  protocols: ["websocket"],
  capabilities: { ...NONE, audio: true, text: true, interruptionSignals: true }
};
const descriptor = adapter.createOmegaRealtimeAdapterDescriptor(config);

/** What the run did with the binding and the probes. */
function counters() {
  return { published: 0, statsSamples: 0, interrupts: 0, probes: [] as string[] };
}

function binding(kinds: readonly RealtimeRoomMediaKind[], served: ReturnType<typeof counters>, { pollers = true, sinks = true } = {}) {
  const room = { localParticipant: { publishData: async () => { served.published += 1; } }, on() { return room; }, off() { return room; } };
  return adapter.createOmegaRealtimeAdapterBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({
      allowAnyParticipant: true,
      room,
      agent: { id: "a", name: "a", instructions: "x", model: "no-model" },
      runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) }),
      sessionId: "media-stop"
    }),
    autoStartMedia: false,
    tracks: kinds.map((kind) => ({ id: `caller-${kind}`, kind, track: { kind, on: () => undefined, off: () => undefined } })),
    statsPollers: pollers ? [{ id: "stats", sample: () => { served.statsSamples += 1; return { id: "rtt", provider: "fake", latencyMs: 1 }; } }] : [],
    interruptControllers: sinks ? [{ id: "barge-in", interrupt: () => { served.interrupts += 1; } }] : []
  });
}

function probes(served: ReturnType<typeof counters>) {
  const probe = (name: string): adapter.OmegaRealtimeConformanceProbe => () => {
    served.probes.push(name);
    return { ok: true, summary: `${name} worked` };
  };
  return {
    capabilityProbes: { audio: probe("audio"), text: probe("text") },
    protocolProbes: { websocket: probe("websocket") }
  };
}

const requirements: Partial<adapter.OmegaRealtimeAdapterConformanceOptions> = {
  requiredProtocols: ["websocket"],
  requiredRuntimes: ["server"],
  requiredCapabilities: ["audio", "text", "interruptionSignals"],
  requiredMediaSources: 1,
  requiredMediaKind: "audio"
};

const REASON = "media_sources failed, so the run stopped before it polled stats, sent an interrupt or ran a probe.";
const gate = (report: adapter.OmegaRealtimeAdapterConformanceReport, id: string) => report.gates.find((item) => item.id === id);

describe("runOmegaRealtimeAdapterConformance: a failed media_sources stops the run before it uses the binding", () => {
  it("polls no stats, sends no interrupt and runs no probe, and each gate it did not run says why", async () => {
    const served = counters();
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor, binding: binding(["video"], served), requiredStatsPollers: 1, requiredInterruptSinks: 1, ...requirements, ...probes(served)
    });
    expect(served).toEqual({ published: 0, statsSamples: 0, interrupts: 0, probes: [] });
    expect(report.status).toBe("failed");
    expect(report.stats).toBeUndefined();
    expect(report.interrupt).toBeUndefined();
    for (const id of ["transport_stats", "interrupt_propagation"]) {
      expect(gate(report, id)).toMatchObject({ status: "skipped", summary: `Not run: ${REASON}`, metadata: { stoppedAt: "media_sources" } });
    }
    for (const name of ["audio", "text", "interruptionSignals"]) {
      expect(gate(report, `capability_probe:${name}`)).toEqual({
        id: `capability_probe:${name}`,
        label: `Capability Probe: ${name}`,
        status: "unverified",
        summary: `Declared capability ${name} is not verified: ${REASON}`,
        metadata: { target: "capability", name, source: "none", stoppedAt: "media_sources" }
      });
    }
    expect(gate(report, "protocol_probe:websocket")).toMatchObject({
      status: "unverified",
      summary: `Declared protocol websocket is not verified: ${REASON}`,
      metadata: { target: "protocol", name: "websocket", source: "none", stoppedAt: "media_sources" }
    });
    // The checks that use neither the binding nor a probe still run.
    expect(gate(report, "stats_pollers")?.status).toBe("passed");
    expect(gate(report, "no_secret_values")?.status).toBe("passed");
    expect(adapter.omegaRealtimeAdapterConformanceReportToReleaseEvidence(report).metadata).toMatchObject({
      verifiedCapabilities: [],
      unverifiedCapabilities: ["audio", "text", "interruptionSignals"],
      unverifiedProtocols: ["websocket"]
    });
  });

  it("with no binding, a probe that needs no binding does not run either", async () => {
    const served = counters();
    const report = await adapter.runOmegaRealtimeAdapterConformance({ descriptor, ...requirements, ...probes(served) });
    expect(gate(report, "media_sources")?.status).toBe("failed");
    expect(served.probes).toEqual([]);
    expect(gate(report, "protocol_probe:websocket")?.metadata).toMatchObject({ stoppedAt: "media_sources" });
  });

  // transport_stats and interrupt_propagation carry stoppedAt only where the stop kept them from running: a
  // binding with a stats poller or an interrupt sink, and the check not turned off. Otherwise each reports
  // as it would without the stop (skipped, or failed when one is required); the probe gates carry stoppedAt
  // in every shape, so the kit CLI still prints its Stopped line. Each shape is what the docs now say.
  const notAvailable = {
    transport_stats: "Realtime transport stats evidence was not available.",
    interrupt_propagation: "Realtime interrupt sink evidence was not available."
  };
  const turnedOff = {
    transport_stats: "Realtime transport stats polling was skipped by conformance options.",
    interrupt_propagation: "Realtime interrupt propagation was skipped by conformance options."
  };
  const shapes: readonly {
    name: string;
    kinds?: readonly RealtimeRoomMediaKind[];
    bindingOptions?: { pollers?: boolean; sinks?: boolean };
    options?: Partial<adapter.OmegaRealtimeAdapterConformanceOptions>;
    status: "skipped" | "failed";
    summaries: Record<"transport_stats" | "interrupt_propagation", string>;
  }[] = [
    { name: "no binding", status: "skipped", summaries: notAvailable },
    { name: "no binding, a poller and a sink required", options: { requiredStatsPollers: 1, requiredInterruptSinks: 1 }, status: "failed", summaries: notAvailable },
    { name: "a camera-only binding with no poller or sink", kinds: ["video"], bindingOptions: { pollers: false, sinks: false }, status: "skipped", summaries: notAvailable },
    {
      name: "a camera-only binding with no poller or sink, both required",
      kinds: ["video"], bindingOptions: { pollers: false, sinks: false }, options: { requiredStatsPollers: 1, requiredInterruptSinks: 1 },
      status: "failed", summaries: notAvailable
    },
    { name: "stats: false and interrupt: false", kinds: ["video"], options: { stats: false, interrupt: false }, status: "skipped", summaries: turnedOff }
  ];
  for (const shape of shapes) {
    it(`${shape.name}: transport_stats and interrupt_propagation report as without the stop; the probe gates carry stoppedAt`, async () => {
      const served = counters();
      const report = await adapter.runOmegaRealtimeAdapterConformance({
        descriptor,
        ...(shape.kinds !== undefined ? { binding: binding(shape.kinds, served, shape.bindingOptions) } : {}),
        ...requirements, ...shape.options, ...probes(served)
      });
      expect(served).toEqual({ published: 0, statsSamples: 0, interrupts: 0, probes: [] });
      expect(report.status).toBe("failed");
      for (const id of ["transport_stats", "interrupt_propagation"] as const) {
        expect(gate(report, id)).toEqual({
          id, label: id === "transport_stats" ? "Transport Stats" : "Interrupt Propagation", status: shape.status, summary: shape.summaries[id]
        });
      }
      for (const id of ["capability_probe:audio", "capability_probe:text", "capability_probe:interruptionSignals", "protocol_probe:websocket"]) {
        expect(gate(report, id)).toMatchObject({ status: "unverified", metadata: { stoppedAt: "media_sources" } });
      }
      const { lines } = await textOutput(report.gates);
      expect(lines.filter((line) => line.startsWith("Stopped at "))).toEqual([
        "Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe."
      ]);
    });
  }

  it("a failed video requirement names a camera, not a microphone, as the source to bind", async () => {
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor, binding: binding(["audio"], counters()), ...requirements, requiredMediaKind: "video"
    });
    expect(gate(report, "media_sources")?.summary).toBe(
      "Video media source count 0 is below required count 1 (1 media source(s) of any kind). Bind a track or frame source of kind \"video\" (the binding's tracks or frameSources, such as the caller's camera track), or pass requiredMediaSources: 0 for a binding with no media."
    );
    const noBinding = await adapter.runOmegaRealtimeAdapterConformance({ descriptor, ...requirements, requiredMediaKind: "video" });
    expect(gate(noBinding, "media_sources")?.summary).toContain("such as the caller's camera track");
    const { lines } = await textOutput(report.gates);
    expect(lines.filter((line) => line.includes("microphone"))).toEqual([]);
  });

  it("with the audio source the same run polls, interrupts, probes and passes (control)", async () => {
    const served = counters();
    const report = await adapter.runOmegaRealtimeAdapterConformance({
      descriptor, binding: binding(["audio"], served), requiredStatsPollers: 1, requiredInterruptSinks: 1, ...requirements, ...probes(served)
    });
    expect(report.gates.filter((item) => item.status !== "passed")).toEqual([]);
    expect(served).toMatchObject({ statsSamples: 1, interrupts: 1, probes: ["audio", "text", "websocket"] });
    expect(served.published).toBeGreaterThan(0);
  });
});

/** The CLI's text output for a precomputed kit result whose report has these gates. */
async function textOutput(gates: readonly object[]) {
  const result = {
    protocol: adapter.OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
    adapterId: "desk", providerId: "desk", checkedAt: "2026-10-24T00:00:00.000Z", status: "failed", ready: false,
    report: { id: "r", status: "failed", gates },
    releaseEvidence: { id: "e", kind: "realtime_provider_conformance", status: "failed", passed: false },
    proofReceipt: { protocol: "omega-evidence-proof/v0", subject: { kind: "realtime_provider_conformance", id: "desk" } },
    summary: { ready: false }
  };
  const moduleRef = `data:text/javascript;base64,${Buffer.from(`export default ${JSON.stringify(result)};\n`).toString("base64")}`;
  let stdout = "";
  const code = await realtimeProviderKitCli(["run", moduleRef], { cwd: tmpdir(), env: {}, stdout: { write(chunk: string) { stdout += chunk; } } });
  return { code, lines: stdout.split("\n").slice(4, -1) };
}

const media = (metadata: Record<string, unknown>) => ({ id: "media_sources", status: "failed", summary: "short of media.", metadata });

describe("omega-realtime-provider-kit text output: failed gates and missing media sources", () => {
  it("prints every failed gate with its summary, in report order, and one line per missing source after media_sources", async () => {
    const { code, lines } = await textOutput([
      { id: "credential_readiness", status: "failed", summary: "Credentials are blocked." },
      media({ observed: 1, required: 3, kind: "audio", mediaSourceCount: 1 }),
      { id: "transport_stats", status: "passed", summary: "fine" }
    ]);
    expect(code).toBe(1);
    expect(lines).toEqual([
      "Failed: credential_readiness: Credentials are blocked.",
      "Failed: media_sources: short of media.",
      "Missing media source 2 of 3: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track.",
      "Missing media source 3 of 3: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track."
    ]);
  });

  it("names the kind it counts: any kind, or video with a camera as the example", async () => {
    expect((await textOutput([media({ observed: 0, required: 1 })])).lines[1]).toBe(
      "Missing media source 1 of 1: any kind. Add a track or frame source to the binding's tracks or frameSources, such as the caller's microphone track."
    );
    expect((await textOutput([media({ observed: 0, required: 1, kind: "video", mediaSourceCount: 0 })])).lines[1]).toBe(
      "Missing media source 1 of 1: kind \"video\". Add a track or frame source of kind \"video\" to the binding's tracks or frameSources, such as the caller's camera track."
    );
  });

  it("prints at most ten source lines, then one line for the rest", async () => {
    const { lines } = await textOutput([media({ observed: 0, required: 12, kind: "audio", mediaSourceCount: 0, binding: false })]);
    expect(lines).toHaveLength(12);
    expect(lines[10]).toBe("Missing media source 10 of 12: kind \"audio\". Pass a binding or bindingFactory with a track or frame source of kind \"audio\" in its tracks or frameSources, such as the caller's microphone track.");
    expect(lines[11]).toBe("Missing media sources 11 to 12 of 12: kind \"audio\", bound the same way.");
  });

  it("an eleventh and last missing source gets its own line, not a range of one", async () => {
    const { lines } = await textOutput([media({ observed: 0, required: 11, kind: "audio", mediaSourceCount: 0 })]);
    expect(lines).toHaveLength(12);
    expect(lines[11]).toBe("Missing media source 11 of 11: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track.");
  });

  it("a failed gate with no summary or no counts prints its id alone, with no missing-source line", async () => {
    expect((await textOutput([{ id: "media_sources", status: "failed" }, { id: "binding_present", status: "failed" }])).lines).toEqual([
      "Failed: media_sources",
      "Failed: binding_present"
    ]);
  });
});
