// R1-realtime-kits-c-d: the generic kit, and so omega-realtime-provider-kit, requires
// no media source unless the module sets requiredMediaSources, and a media_sources gate with nothing
// required passes on any binding. So the run says so in words: the kit summary carries
// requiredMediaSources and mediaRequirementSource, the text output prints "media sources: none required"
// (with "; this module did not set requiredMediaSources" when the option was left out), and the --json
// payload carries the same words as mediaSources. A run that requires a source prints neither (control).
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createRealtimeRoomDataChannelAdapter, type RealtimeRoomMediaKind } from "@omega/core";
import {
  createOmegaRealtimeAdapterBinding,
  createOmegaRealtimeProviderAdapter,
  OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
  runOmegaRealtimeProviderConformanceKit,
  type OmegaRealtimeAdapterConfig,
  type OmegaRealtimeProviderConformanceKitOptions
} from "./index.js";
import { realtimeProviderKitCli } from "./cli.js";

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

const config: OmegaRealtimeAdapterConfig = {
  id: "media-desk",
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
const passingProbe = () => ({ ok: true, summary: "stand-in probe" });

/** A module's kit options: a binding with the given tracks, a probe for each declared item, and `media`. */
function kit(kinds: readonly RealtimeRoomMediaKind[], media: Partial<OmegaRealtimeProviderConformanceKitOptions> = {}): OmegaRealtimeProviderConformanceKitOptions {
  return {
    provider,
    bindingFactory: () => createOmegaRealtimeAdapterBinding(config, {
      adapter: createRealtimeRoomDataChannelAdapter({ allowAnyParticipant: true, room: new FakeRoom(), agent: { id: "desk", name: "Desk", instructions: "x", model: "none" } }),
      tracks: kinds.map((kind, index) => ({ id: `caller-${kind}-${index}`, track: new FakeTrack(`caller-${kind}-${index}`, kind) })),
      statsPollers: [{ id: "room-stats", sample: () => ({ id: "rtt", provider: "fake", latencyMs: 9 }) }],
      interruptControllers: [{ id: "barge-in", interrupt: () => {} }]
    }),
    requiredProtocols: ["data-channel"],
    requiredRuntimes: ["server"],
    requiredCapabilities: ["audio", "data", "interruptionSignals"],
    capabilityProbes: { audio: passingProbe, data: passingProbe },
    protocolProbes: { "data-channel": passingProbe },
    ...media
  };
}

const KIT_KEY = "omega.test.r1-realtime-kits-c-d.media-requirement";
const KIT_MODULE = `data:text/javascript;base64,${Buffer.from(`export default (context) => globalThis[Symbol.for("${KIT_KEY}")](context);\n`).toString("base64")}`;

async function runCli(options: unknown, args: readonly string[] = [], cwd = tmpdir()) {
  const slot = globalThis as unknown as Record<symbol, unknown>;
  slot[Symbol.for(KIT_KEY)] = () => options;
  let stdout = "";
  try {
    const code = await realtimeProviderKitCli(["run", KIT_MODULE, ...args], { cwd, env: {}, stdout: { write(chunk: string) { stdout += chunk; } } });
    return { code, stdout };
  } finally {
    delete slot[Symbol.for(KIT_KEY)];
  }
}

const HEAD = "Realtime provider kit: passed\nAdapter: media-desk\nProvider: fake-rooms\nReady: yes\n";

describe("the generic kit says when it required no media source", () => {
  it("the kit summary carries requiredMediaSources and where it came from", async () => {
    const unset = await runOmegaRealtimeProviderConformanceKit(kit(["video"]));
    expect(unset.summary).toMatchObject({ requiredMediaSources: 0, mediaRequirementSource: "default" });
    const zero = await runOmegaRealtimeProviderConformanceKit(kit(["video"], { requiredMediaSources: 0 }));
    expect(zero.summary).toMatchObject({ requiredMediaSources: 0, mediaRequirementSource: "options" });
    const two = await runOmegaRealtimeProviderConformanceKit(kit(["audio", "audio"], { requiredMediaSources: 2, requiredMediaKind: "audio" }));
    expect(two.summary).toMatchObject({ requiredMediaSources: 2, mediaRequirementSource: "options" });
  });

  it("a module that leaves requiredMediaSources out: a camera-only run passes, and the text output says nothing was required", async () => {
    const { code, stdout } = await runCli(kit(["video"]));
    expect(code).toBe(0);
    expect(stdout).toBe(`${HEAD}media sources: none required; this module did not set requiredMediaSources\n`);
  });

  it("a module that sets requiredMediaSources: 0 gets the plain line", async () => {
    const { code, stdout } = await runCli(kit(["video"], { requiredMediaSources: 0 }));
    expect(code).toBe(0);
    expect(stdout).toBe(`${HEAD}media sources: none required\n`);
  });

  it("--json carries the same words as mediaSources, also when the result goes to a file", async () => {
    const unset = JSON.parse((await runCli(kit(["video"]), ["--json"])).stdout) as Record<string, unknown>;
    expect(Object.keys(unset)).toEqual(["action", "protocol", "adapterId", "providerId", "status", "ready", "mediaSources", "files", "result"]);
    expect(unset.mediaSources).toBe("none required; this module did not set requiredMediaSources");
    const zero = JSON.parse((await runCli(kit(["video"], { requiredMediaSources: 0 }), ["--json"])).stdout) as Record<string, unknown>;
    expect(zero.mediaSources).toBe("none required");

    const dir = await mkdtemp(path.join(tmpdir(), "omega-realtime-kit-media-"));
    const toFile = JSON.parse((await runCli(kit(["video"]), ["--json", "--out", "kit.json"], dir)).stdout) as Record<string, unknown>;
    expect(toFile).not.toHaveProperty("result");
    expect(toFile.mediaSources).toBe("none required; this module did not set requiredMediaSources");
    const written = JSON.parse(await readFile(path.join(dir, "kit.json"), "utf8")) as { summary: Record<string, unknown> };
    expect(written.summary).toMatchObject({ requiredMediaSources: 0, mediaRequirementSource: "default" });
  });

  it("a module that requires a source prints no media sources line and no mediaSources key (control)", async () => {
    const options = kit(["audio"], { requiredMediaSources: 1, requiredMediaKind: "audio" });
    const text = await runCli(options);
    expect(text.code).toBe(0);
    expect(text.stdout).toBe(HEAD);
    const json = JSON.parse((await runCli(options, ["--json"])).stdout) as Record<string, unknown>;
    expect(json).not.toHaveProperty("mediaSources");
  });

  it("a precomputed result without those summary fields prints no media sources line (control)", async () => {
    const result = {
      protocol: OMEGA_REALTIME_PROVIDER_CONFORMANCE_KIT_PROTOCOL,
      adapterId: "older", providerId: "older", checkedAt: "2026-10-24T00:00:00.000Z", status: "passed", ready: true,
      report: { id: "r", status: "passed", gates: [] },
      releaseEvidence: { id: "e", kind: "realtime_provider_conformance", status: "passed", passed: true },
      proofReceipt: { protocol: "omega-evidence-proof/v0", subject: { kind: "realtime_provider_conformance", id: "older" } },
      summary: { ready: true }
    };
    const { code, stdout } = await runCli(result);
    expect(code).toBe(0);
    expect(stdout).toBe("Realtime provider kit: passed\nAdapter: older\nProvider: older\nReady: yes\n");
  });
});
