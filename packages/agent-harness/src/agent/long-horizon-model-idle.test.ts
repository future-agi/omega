// The idle limit the harness and `omega agents` pass when they build a model provider themselves: 900 s of vendor
// silence (LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS) on the long-horizon profiles, not the core adapter's 300 s default.
// `vertex:` and `vertex-maas:` keep no provider idle limit (the transport's 15 minutes still apply), and an injected
// provider, which the caller built with its own timeoutMs, is never rebuilt.
import { describe, expect, it } from "vitest";
import { LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS } from "@omega/core";
import { longHorizonModelIdleOptions } from "./long-horizon-model-idle.js";
import { fullProfile, leanProfile, longHorizonProfile, longHorizonV2Profile, pythonSessionProfile, pythonSessionReplaceProfile, ablate } from "./profiles.js";

describe("longHorizonModelIdleOptions", () => {
  it("is 900,000 ms", () => {
    expect(LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS).toBe(900_000);
  });

  it.each([
    ["full", fullProfile().id],
    ["long-horizon-v1", longHorizonProfile().id],
    ["long-horizon-v2", longHorizonV2Profile().id],
    ["python-session-v1", pythonSessionProfile().id],
    ["python-session-v1-replace", pythonSessionReplaceProfile().id],
    ["an ablated long-horizon-v2", ablate(longHorizonV2Profile(), "foraging").id]
  ])("%s: vendor specs get timeoutMs 900,000", (_name, profileId) => {
    for (const spec of ["openai:gpt-4o-mini", "anthropic:claude-sonnet-4-6", "Groq:openai/gpt-oss-120b"]) {
      expect(longHorizonModelIdleOptions(spec, profileId)).toEqual({ timeoutMs: 900_000 });
    }
  });

  it("omega agents (no profile id) gets timeoutMs 900,000 on vendor specs", () => {
    expect(longHorizonModelIdleOptions("openai:gpt-4o-mini")).toEqual({ timeoutMs: 900_000 });
  });

  it("leaves vertex:, vertex-maas: and echo with no provider idle limit; lean gets the long-run limit too", () => {
    for (const spec of ["vertex:gemini-3.5-flash", "Vertex-MaaS:zai-org/glm-5-maas", "echo"]) {
      expect(longHorizonModelIdleOptions(spec, fullProfile().id)).toEqual({});
      expect(longHorizonModelIdleOptions(spec)).toEqual({});
    }
    expect(longHorizonModelIdleOptions("openai:gpt-4o-mini", leanProfile().id)).toEqual({ timeoutMs: 900_000 });
  });
});
