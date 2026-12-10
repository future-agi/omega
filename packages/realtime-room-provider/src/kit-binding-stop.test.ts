// R1-realtime-kits-c-d: a room provider's kit module built through bindingFactory
// gets a binding whose media subscriptions start when it is built, before the media_sources gate. When
// the kit CLI's run ends, stopped at media_sources or passing, the kit stops that binding: no listener
// stays on the caller's tracks. A binding the module passes as `binding` is the module's, and the kit
// leaves it running (control).
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import {
  createRealtimeRoomDataChannelAdapter,
  OmegaRuntime,
  ProviderRegistry,
  type ModelProvider,
  type ModelResponse,
  type RealtimeRoomMediaKind,
  type RealtimeTransportBinding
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

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A participant's track that counts the listeners still attached to it: one live subscription is two. */
class CountingTrack {
  private readonly listeners = new Set<unknown>();
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(_event: string, listener: unknown): this { this.listeners.add(listener); return this; }
  off(_event: string, listener: unknown): this { this.listeners.delete(listener); return this; }
  get live(): number { return this.listeners.size; }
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

function roomBinding(tracks: readonly CountingTrack[]): RealtimeTransportBinding {
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "no-model" };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) });
  return provider.createBinding({
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent, runtime, sessionId: "kit-binding-stop" }),
    participants: [{ peer: { identity: "caller" }, tracks: tracks.map((track) => ({ id: track.id, track })) }],
    statsPollers: [{ id: "room-stats", source: "room", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 42 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

/** The room kit module: one audio source required, and a probe for each declared item. */
function roomKit(binding: Pick<OmegaRealtimeProviderConformanceKitOptions, "binding" | "bindingFactory">): OmegaRealtimeProviderConformanceKitOptions {
  return {
    provider: provider.adapter,
    ...binding,
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: () => [{ kind: "audio", data: new Uint8Array([1, 2, 3]) }] }),
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) }
  };
}

const KIT_KEY = "omega.test.r1-realtime-kits-c-d.room-kit-stop";
const KIT_MODULE = `data:text/javascript;base64,${Buffer.from(`export default (context) => globalThis[Symbol.for("${KIT_KEY}")](context);\n`).toString("base64")}`;

async function runKitCli(options: OmegaRealtimeProviderConformanceKitOptions) {
  const slot = globalThis as unknown as Record<symbol, unknown>;
  slot[Symbol.for(KIT_KEY)] = () => options;
  let stdout = "";
  try {
    const code = await realtimeProviderKitCli(["run", KIT_MODULE], { cwd: tmpdir(), env: {}, stdout: { write(chunk: string) { stdout += chunk; } } });
    return { code, stdout };
  } finally {
    delete slot[Symbol.for(KIT_KEY)];
  }
}

describe("omega-realtime-provider-kit: the room binding the kit built does not outlive the run", () => {
  it("a run stopped at media_sources leaves no listener on the caller's camera", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    let liveAtBuild = -1;
    const { code, stdout } = await runKitCli(roomKit({
      bindingFactory: () => { const binding = roomBinding([camera]); liveAtBuild = camera.live; return binding; }
    }));
    expect(code).toBe(1);
    expect(stdout).toContain("\nStopped at media_sources: the kit polled no stats, sent no interrupt and ran no probe.\n");
    expect(liveAtBuild).toBe(2);
    expect(camera.live).toBe(0);
  });

  it("a passing run leaves no listener on the caller's microphone or camera", async () => {
    const mic = new CountingTrack("caller-mic", "audio");
    const camera = new CountingTrack("caller-camera", "video");
    const { code, stdout } = await runKitCli(roomKit({ bindingFactory: () => roomBinding([mic, camera]) }));
    expect(stdout).toMatch(/^Realtime provider kit: passed$/m);
    expect(code).toBe(0);
    expect(mic.live).toBe(0);
    expect(camera.live).toBe(0);
  });

  it("a binding the module passes keeps its subscriptions after a stopped and a passing run (control)", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const stopped = roomBinding([camera]);
    expect((await runKitCli(roomKit({ binding: stopped }))).code).toBe(1);
    expect(camera.live).toBe(2);
    const mic = new CountingTrack("caller-mic", "audio");
    const passing = roomBinding([mic]);
    expect((await runKitCli(roomKit({ binding: passing }))).code).toBe(0);
    expect(mic.live).toBe(2);
    stopped.stop();
    passing.stop();
    expect(camera.live + mic.live).toBe(0);
  });
});
