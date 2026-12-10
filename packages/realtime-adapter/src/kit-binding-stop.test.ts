// R1-realtime-kits-c-d: a binding starts its media subscriptions when it is built,
// and bindingFactory runs before the media_sources gate. So when a kit run ends, whether it stopped at
// media_sources, passed, failed or threw, the kit stops the binding it built through bindingFactory: no
// media subscription outlives the run. A binding the caller passes is the caller's, and keeps running.
// "Live" is counted two ways: the binding's own mediaSubscriptions, and the listeners still attached to
// the caller's track (a track subscription is a frame and an ended listener on the track).
import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomMediaKind, type RealtimeTransportBinding } from "@omega/core";
import {
  createOmegaRealtimeAdapterBinding,
  createOmegaRealtimeProviderAdapter,
  runOmegaRealtimeProviderConformanceKit,
  type OmegaRealtimeAdapterConfig,
  type OmegaRealtimeAdapterCredentialResolution,
  type OmegaRealtimeProviderConformanceKitOptions
} from "./index.js";

class FakeRoom {
  readonly localParticipant = { publishData: async () => {} };
  on(): this { return this; }
  off(): this { return this; }
}

/** A caller's track that counts the listeners attached to it; `failDetach` makes `off` throw. */
class CountingTrack {
  private readonly listeners = new Set<unknown>();
  failDetach: string | undefined;
  constructor(readonly id: string, readonly kind: RealtimeRoomMediaKind) {}
  on(_event: string, listener: unknown): this { this.listeners.add(listener); return this; }
  off(_event: string, listener: unknown): this {
    if (this.failDetach !== undefined) throw new Error(this.failDetach);
    this.listeners.delete(listener);
    return this;
  }
  get live(): number { return this.listeners.size; }
}

/** An audio frame source that never ends on its own: its stream stays open until the binding stops it. */
function heldAudioFrames() {
  const state = { open: 0 };
  const frames: AsyncIterable<unknown> = {
    [Symbol.asyncIterator]() {
      state.open += 1;
      let closed = false;
      let release: ((result: IteratorResult<unknown>) => void) | undefined;
      return {
        next: () => closed ? Promise.resolve({ done: true, value: undefined }) : new Promise<IteratorResult<unknown>>((resolve) => { release = resolve; }),
        return: () => {
          if (!closed) { closed = true; state.open -= 1; release?.({ done: true, value: undefined }); }
          return Promise.resolve({ done: true, value: undefined });
        }
      };
    }
  };
  return { frames, state };
}

const config: OmegaRealtimeAdapterConfig = {
  id: "teardown-room",
  provider: "fake-rooms",
  runtimes: ["server"],
  protocols: ["data-channel"],
  capabilities: {
    audio: true, data: true, interruptionSignals: true,
    video: false, text: false, duplex: false, browserClient: false, serverWorkers: false, telephony: false,
    recording: false, ingress: false, egress: false, handoff: false
  }
};
const provider = createOmegaRealtimeProviderAdapter(config);
const agent = { id: "desk", name: "Desk", instructions: "x", model: "none" };
const passingProbe = () => ({ ok: true, summary: "stand-in probe" });

function buildBinding(camera: CountingTrack, frames?: AsyncIterable<unknown>): RealtimeTransportBinding {
  return createOmegaRealtimeAdapterBinding(config, {
    adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent }),
    tracks: [{ id: camera.id, track: camera }],
    ...(frames !== undefined ? { frameSources: [{ id: "caller-mic-frames", kind: "audio" as const, frames }] } : {}),
    statsPollers: [{ id: "room-stats", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 9 }) }],
    interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
  });
}

/** The kit options of a room that wants one audio source, with a probe for each declared item. */
function kitOptions(extra: Partial<OmegaRealtimeProviderConformanceKitOptions>): OmegaRealtimeProviderConformanceKitOptions {
  return {
    provider,
    requiredMediaSources: 1,
    requiredMediaKind: "audio",
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: { audio: passingProbe, data: passingProbe },
    protocolProbes: { "data-channel": passingProbe },
    ...extra
  };
}

/** A bindingFactory that records the binding it built and how many media subscriptions it had right after. */
function recordingFactory(build: () => RealtimeTransportBinding) {
  const built: { binding?: RealtimeTransportBinding; subscriptionsAtBuild?: number; calls: number } = { calls: 0 };
  return {
    built,
    bindingFactory: () => {
      built.calls += 1;
      built.binding = build();
      built.subscriptionsAtBuild = built.binding.mediaSubscriptions.length;
      return built.binding;
    }
  };
}

describe("runOmegaRealtimeProviderConformanceKit stops the binding its bindingFactory built", () => {
  it("a run that stops at media_sources leaves no media subscription of the built binding live", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const { built, bindingFactory } = recordingFactory(() => buildBinding(camera));
    const result = await runOmegaRealtimeProviderConformanceKit(kitOptions({ bindingFactory }));
    expect(result.report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("failed");
    expect(built.subscriptionsAtBuild).toBe(1); // the binding started the camera's subscription when it was built
    expect(built.binding?.mediaSubscriptions.length).toBe(0);
    expect(camera.live).toBe(0);
  });

  it("a passing run stops its built binding too: the track's listeners are detached and the frame stream is closed", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const mic = heldAudioFrames();
    const { built, bindingFactory } = recordingFactory(() => buildBinding(camera, mic.frames));
    const result = await runOmegaRealtimeProviderConformanceKit(kitOptions({ bindingFactory }));
    expect(result.status).toBe("passed");
    expect(built.subscriptionsAtBuild).toBe(2);
    expect(built.binding?.mediaSubscriptions.length).toBe(0);
    expect(camera.live).toBe(0);
    expect(mic.state.open).toBe(0);
  });

  it("a run that throws stops its built binding, and the run's own error is the one thrown", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const { built, bindingFactory } = recordingFactory(() => buildBinding(camera));
    // A credential resolution that is not one: the credential gate throws inside the run.
    const notAResolution = { adapterId: "teardown-room", status: "ready" } as unknown as OmegaRealtimeAdapterCredentialResolution;
    await expect(runOmegaRealtimeProviderConformanceKit(kitOptions({ bindingFactory, credentialResolution: notAResolution })))
      .rejects.toThrow(TypeError);
    expect(built.calls).toBe(1);
    expect(built.binding?.mediaSubscriptions.length).toBe(0);
    expect(camera.live).toBe(0);
  });

  it("a stop() that throws fails the kit with an error that says so, with the run's secret values redacted", async () => {
    const secret = ["fixture", "room", "token", "teardown", "0427"].join("-");
    const camera = new CountingTrack("caller-camera", "video");
    camera.failDetach = `track detach failed for ${secret}`;
    const { built, bindingFactory } = recordingFactory(() => buildBinding(camera));
    const run = runOmegaRealtimeProviderConformanceKit(kitOptions({ bindingFactory, forbiddenSubstrings: [secret] }));
    const error = await run.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "The conformance kit stopped the binding its bindingFactory built, and stop() threw: track detach failed for [redacted]. A media subscription may still be live."
    );
    expect((error as Error).message).not.toContain(secret);
    expect(built.calls).toBe(1);
  });

  it("a binding the caller passes keeps running, after a stopped run and after a passing run (control)", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const stoppedRun = buildBinding(camera);
    const stopped = await runOmegaRealtimeProviderConformanceKit(kitOptions({ binding: stoppedRun }));
    expect(stopped.report.gates.find((gate) => gate.id === "media_sources")?.status).toBe("failed");
    expect(stoppedRun.mediaSubscriptions.length).toBe(1);
    expect(camera.live).toBe(2);

    const camera2 = new CountingTrack("caller-camera-2", "video");
    const mic = heldAudioFrames();
    const passingRun = buildBinding(camera2, mic.frames);
    const passed = await runOmegaRealtimeProviderConformanceKit(kitOptions({ binding: passingRun }));
    expect(passed.status).toBe("passed");
    expect(passingRun.mediaSubscriptions.length).toBe(2);
    expect(camera2.live).toBe(2);
    expect(mic.state.open).toBe(1);
    passingRun.stop();
    stoppedRun.stop();
    expect(mic.state.open).toBe(0);
  });

  it("with both a binding and a bindingFactory, the factory is not called and the caller's binding keeps running (control)", async () => {
    const camera = new CountingTrack("caller-camera", "video");
    const binding = buildBinding(camera);
    const { built, bindingFactory } = recordingFactory(() => buildBinding(new CountingTrack("unused", "video")));
    await runOmegaRealtimeProviderConformanceKit(kitOptions({ binding, bindingFactory }));
    expect(built.calls).toBe(0);
    expect(binding.mediaSubscriptions.length).toBe(1);
    expect(camera.live).toBe(2);
    binding.stop();
  });
});
