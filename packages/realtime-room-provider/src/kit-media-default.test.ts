// R1-realtime-kits-c-d: through omega-realtime-provider-kit, a room provider's kit
// module that does not set requiredMediaSources gets the generic kit's default, 0, so a binding with only
// the caller's camera passes media_sources. The media gate must not pass silently: the text output says
// "media sources: none required; this module did not set requiredMediaSources", and --json carries the
// same words as mediaSources. A module that sets requiredMediaSources: 0 itself gets the plain line, and
// one that sets 1 (the room kit's own default) gets neither (control).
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

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

class FakeTrack {
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(): this { return this; }
  off(): this { return this; }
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

/** A room kit module's options: the caller's tracks of `kinds`, a probe for each declared item, and `media`. */
function roomKit(kinds: readonly RealtimeRoomMediaKind[], media: Partial<OmegaRealtimeProviderConformanceKitOptions>): OmegaRealtimeProviderConformanceKitOptions {
  const agent = { id: "desk", name: "Desk", instructions: "x", model: "no-model" };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(new NoModel()) });
  return {
    provider: provider.adapter,
    bindingFactory: () => provider.createBinding({
      adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent, runtime, sessionId: "kit-media-default" }),
      participants: [{ peer: { identity: "caller" }, tracks: kinds.map((kind) => ({ id: `caller-${kind}`, track: new FakeTrack(`caller-${kind}`, kind) })) }],
      statsPollers: [{ id: "room-stats", source: "room", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 42 }) }],
      interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
    }),
    requiredStatsPollers: 1,
    requiredInterruptSinks: 1,
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: {
      audio: createOmegaRealtimeMediaFrameProbe({ kind: "audio", frames: () => [{ kind: "audio", data: new Uint8Array([1, 2, 3]) }] }),
      data: createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" })
    },
    protocolProbes: { "data-channel": createOmegaRealtimeDataChannelProbe({ participantIdentity: "caller" }) },
    ...media
  };
}

const KIT_KEY = "omega.test.r1-realtime-kits-c-d.room-kit-media";
const KIT_MODULE = `data:text/javascript;base64,${Buffer.from(`export default (context) => globalThis[Symbol.for("${KIT_KEY}")](context);\n`).toString("base64")}`;

async function runKitCli(options: OmegaRealtimeProviderConformanceKitOptions, args: readonly string[] = []) {
  const slot = globalThis as unknown as Record<symbol, unknown>;
  slot[Symbol.for(KIT_KEY)] = () => options;
  let stdout = "";
  try {
    const code = await realtimeProviderKitCli(["run", KIT_MODULE, ...args], { cwd: tmpdir(), env: {}, stdout: { write(chunk: string) { stdout += chunk; } } });
    return { code, stdout };
  } finally {
    delete slot[Symbol.for(KIT_KEY)];
  }
}

const PASSED = "Realtime provider kit: passed\nAdapter: support-room\nProvider: fake-rooms\nReady: yes\n";

describe("omega-realtime-provider-kit: a room kit module that requires no media source says so", () => {
  it("a module without requiredMediaSources prints that it did not set it, and a camera-only binding passes", async () => {
    const { code, stdout } = await runKitCli(roomKit(["video"], {}));
    expect(code).toBe(0);
    expect(stdout).toBe(`${PASSED}media sources: none required; this module did not set requiredMediaSources\n`);
  });

  it("its --json carries the same words as mediaSources", async () => {
    const { code, stdout } = await runKitCli(roomKit(["video"], {}), ["--json"]);
    expect(code).toBe(0);
    const payload = JSON.parse(stdout) as Record<string, unknown> & { result: { summary: Record<string, unknown> } };
    expect(payload.mediaSources).toBe("none required; this module did not set requiredMediaSources");
    expect(payload.result.summary).toMatchObject({ requiredMediaSources: 0, mediaRequirementSource: "default" });
  });

  it("a module that sets requiredMediaSources: 0 prints the plain none-required line", async () => {
    const text = await runKitCli(roomKit(["video"], { requiredMediaSources: 0 }));
    expect(text.code).toBe(0);
    expect(text.stdout).toBe(`${PASSED}media sources: none required\n`);
    const json = JSON.parse((await runKitCli(roomKit(["video"], { requiredMediaSources: 0 }), ["--json"])).stdout) as Record<string, unknown>;
    expect(json.mediaSources).toBe("none required");
  });

  it("a module that sets requiredMediaSources: 1 with the caller's microphone prints neither line (control)", async () => {
    const options = roomKit(["audio"], { requiredMediaSources: 1, requiredMediaKind: "audio" });
    const { code, stdout } = await runKitCli(options);
    expect(code).toBe(0);
    expect(stdout).toBe(PASSED);
    expect(JSON.parse((await runKitCli(options, ["--json"])).stdout)).not.toHaveProperty("mediaSources");
  });
});
