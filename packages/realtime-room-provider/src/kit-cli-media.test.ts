// R1-realtime-kits-c: a room provider's kit run through the kit CLI that has no
// audio source exits non-zero before it serves anything, and its text output names each missing media
// source with its kind and how to bind one, not only the `Not verified:` ids. Serving is anything that
// uses the room or the binding: a stats poll, the kit's interrupt, a probe. The --json output stays as
// it is. The control with the caller's microphone passes and serves every step.
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
  type RealtimeRoomMediaKind
} from "@omega/core";
import {
  createOmegaRealtimeDataChannelProbe,
  createOmegaRealtimeMediaFrameProbe,
  type OmegaRealtimeProviderConformanceKitOptions
} from "@omega/realtime-adapter";
import { realtimeProviderKitCli } from "@omega/realtime-adapter/cli";
import { createOmegaRoomRealtimeProvider } from "./index.js";

class NoModel implements ModelProvider {
  readonly id = "no-model";
  readonly supports = ["text"] as const;
  async generate(): Promise<ModelResponse> {
    throw new Error("the conformance kit never runs a turn");
  }
}

/** A room that counts what the kit sends through it: stats and interrupt events, probe acks. */
class CountingRoom {
  published = 0;
  readonly localParticipant = { publishData: async () => { this.published += 1; } };
  on(): this { return this; }
  off(): this { return this; }
}

class FakeTrack {
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(): this { return this; }
  off(): this { return this; }
}

/** Every step of a kit run that serves: a frame stream the audio probe opens, a stats sample, an interrupt. */
interface Served {
  framesOpened: number;
  statsSamples: number;
  interrupts: number;
  readonly room: CountingRoom;
}

const provider = createOmegaRoomRealtimeProvider({
  id: "support-room",
  provider: "fake-rooms",
  runtimes: ["server"],
  protocols: ["data-channel"],
  capabilities: {
    video: false, text: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
    recording: false, ingress: false, egress: false, handoff: false
  }
});

/**
 * The kit module's options for this room: the room kit's media requirement (one `"audio"` source), a
 * stats poller and an interrupt controller, and a probe for each declared item. `tracks` undefined
 * means no binding at all.
 */
function roomKit(tracks: readonly RealtimeRoomMediaKind[] | undefined): { readonly options: OmegaRealtimeProviderConformanceKitOptions; readonly served: Served } {
  const served: Served = { framesOpened: 0, statsSamples: 0, interrupts: 0, room: new CountingRoom() };
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "no-model" };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) });
  const options: OmegaRealtimeProviderConformanceKitOptions = {
    provider: provider.adapter,
    ...(tracks === undefined ? {} : {
      bindingFactory: () => provider.createBinding({
        adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: served.room, agent, runtime, sessionId: "kit-cli-media" }),
        participants: [{ peer: { identity: "caller" }, tracks: tracks.map((kind) => ({ id: `caller-${kind}`, track: new FakeTrack(`caller-${kind}`, kind) })) }],
        statsPollers: [{ id: "room-stats", source: "room", sample: () => { served.statsSamples += 1; return { id: "rtt", provider: "fake", latencyMs: 42 }; } }],
        interruptControllers: [{ id: "barge-in", interrupt: () => { served.interrupts += 1; } }]
      })
    }),
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredStatsPollers: tracks === undefined ? 0 : 1,
    requiredInterruptSinks: tracks === undefined ? 0 : 1,
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({
        kind: "audio",
        frames: () => { served.framesOpened += 1; return [{ kind: "audio", data: new Uint8Array([1, 2, 3]) }]; }
      }),
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  };
  return { options, served };
}

const KIT_KEY = "omega.test.r1-realtime-kits-c.room-kit";
/** The module the CLI loads: its default export returns the kit options the test put on globalThis. */
const KIT_MODULE = `data:text/javascript;base64,${Buffer.from(`export default (context) => globalThis[Symbol.for("${KIT_KEY}")](context);\n`).toString("base64")}`;

async function runKitCli(options: OmegaRealtimeProviderConformanceKitOptions, args: readonly string[] = []) {
  const slot = globalThis as unknown as Record<symbol, unknown>;
  slot[Symbol.for(KIT_KEY)] = () => options;
  let stdout = "";
  try {
    const code = await realtimeProviderKitCli(["run", KIT_MODULE, ...args], {
      cwd: tmpdir(),
      env: {},
      stdout: { write(chunk: string) { stdout += chunk; } }
    });
    return { code, stdout };
  } finally {
    delete slot[Symbol.for(KIT_KEY)];
  }
}

const NOTHING_SERVED = { framesOpened: 0, statsSamples: 0, interrupts: 0, published: 0 };
const servedCounts = (served: Served) => ({
  framesOpened: served.framesOpened, statsSamples: served.statsSamples, interrupts: served.interrupts, published: served.room.published
});

describe("omega-realtime-provider-kit: a room kit run with no audio source stops before it serves", () => {
  it("a binding with only a camera exits 1, prints the failed media_sources gate and the missing audio source, and serves nothing", async () => {
    const { options, served } = roomKit(["video"]);
    const { code, stdout } = await runKitCli(options);
    expect(code).toBe(1);
    expect(stdout).toBe([
      "Realtime provider kit: failed",
      "Adapter: support-room",
      "Provider: fake-rooms",
      "Ready: no",
      "Failed: media_sources: Audio media source count 0 is below required count 1 (1 media source(s) of any kind). Bind a track or frame source of kind \"audio\" (the binding's tracks or frameSources, such as the caller's microphone track), or pass requiredMediaSources: 0 for a binding with no media.",
      "Missing media source 1 of 1: kind \"audio\". Add a track or frame source of kind \"audio\" to the binding's tracks or frameSources, such as the caller's microphone track.",
      "Stopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.",
      "Not verified: capability_probe:audio, capability_probe:data, capability_probe:interruptionSignals, protocol_probe:data-channel",
      ""
    ].join("\n"));
    expect(servedCounts(served)).toEqual(NOTHING_SERVED);
  });

  it("with no binding at all, the missing source line says to pass one, and no probe runs either", async () => {
    const { options, served } = roomKit(undefined);
    const { code, stdout } = await runKitCli(options);
    expect(code).toBe(1);
    expect(stdout).toContain("\nFailed: media_sources: No binding was passed, so there is no audio media source (1 required). ");
    expect(stdout).toContain("\nMissing media source 1 of 1: kind \"audio\". Pass a binding or bindingFactory with a track or frame source of kind \"audio\" in its tracks or frameSources, such as the caller's microphone track.\n");
    expect(stdout).toContain("\nStopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.\n");
    expect(servedCounts(served)).toEqual(NOTHING_SERVED);
  });

  it("--json keeps its payload and carries the failed gate in the result (pin)", async () => {
    const { options } = roomKit(["video"]);
    const { code, stdout } = await runKitCli(options, ["--json"]);
    expect(code).toBe(1);
    const payload = JSON.parse(stdout) as Record<string, unknown> & { result: { report: { gates: { id: string }[] } } };
    expect(Object.keys(payload)).toEqual(["action", "protocol", "adapterId", "providerId", "status", "ready", "files", "result"]);
    expect(payload).toMatchObject({ action: "realtime-provider-kit.run", status: "failed", ready: false, files: {} });
    expect(payload.result.report.gates.find((gate) => gate.id === "media_sources")).toMatchObject({
      status: "failed",
      metadata: { observed: 0, required: 1, kind: "audio", mediaSourceCount: 1 }
    });
    expect(stdout).not.toContain("Missing media source");
  });

  it("with the caller's microphone the same kit passes, exits 0 and serves every step (control)", async () => {
    const { options, served } = roomKit(["audio", "video"]);
    const { code, stdout } = await runKitCli(options);
    expect(stdout).toBe("Realtime provider kit: passed\nAdapter: support-room\nProvider: fake-rooms\nReady: yes\n");
    expect(code).toBe(0);
    expect(served.framesOpened).toBe(1);
    expect(served.statsSamples).toBe(1);
    expect(served.interrupts).toBe(1);
    expect(served.room.published).toBeGreaterThan(0);
  });
});
