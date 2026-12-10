import { describe, it, expect } from "vitest";
import {
  PROBE_TTL_MS,
  classifyProviderRejection,
  isObservationExpired,
  liveObservations
} from "./classify-rejection.js";
import { createBuiltinModelRegistry } from "./registry.js";
import { modelDescriptorsFromCatalog } from "./catalog-ingest.js";

const BASE = {
  providerId: "openai",
  endpointId: "codex",
  modelId: "gpt-5.6-terra",
  observedAt: "2026-07-26T12:00:00.000Z"
};

describe("recognised rejections become negative constraints", () => {
  const table = [
    {
      name: "temperature",
      status: 400,
      body: '{"detail":"Unsupported parameter: temperature"}',
      capability: "temperature"
    },
    {
      name: "stream-only",
      status: 400,
      body: '{"detail":"Stream must be set to true"}',
      capability: "nonStreaming"
    },
    {
      name: "tool_choice",
      status: 400,
      body: '{"error":{"message":"Invalid value for tool_choice"}}',
      capability: "toolChoiceNone"
    },
    {
      name: "max_output_tokens",
      status: 400,
      body: '{"detail":"Unsupported parameter: max_output_tokens"}',
      capability: "honorsMaxOutputTokens"
    },
    {
      name: "store",
      status: 400,
      body: '{"detail":"Store must be set to false"}',
      capability: "serverSidePersistence"
    },
    {
      name: "response_format",
      status: 422,
      body: '{"error":"response_format is not supported"}',
      capability: "structuredOutput"
    }
  ] as const;

  for (const row of table) {
    it(`classifies ${row.name}`, () => {
      const result = classifyProviderRejection({ ...BASE, status: row.status, body: row.body });
      expect(result.kind).toBe("capability");
      if (result.kind !== "capability") return;
      expect(result.observation.capability).toBe(row.capability);
      expect(result.observation.value).toBe("no");
      expect(result.observation.endpointRef).toBe("openai/codex");
      expect(result.observation.modelId).toBe("gpt-5.6-terra");
      expect(result.observation.observedAt).toBe(BASE.observedAt);
    });
  }
});

describe("the classifier teaches nothing it does not actually recognise", () => {
  it("returns unclassified for an unfamiliar 400", () => {
    const result = classifyProviderRejection({
      ...BASE,
      status: 400,
      body: '{"error":{"message":"Something else entirely went wrong"}}'
    });
    expect(result.kind).toBe("unclassified");
  });

  it("returns unclassified for a 429 or a 500 — those are not capability facts", () => {
    expect(
      classifyProviderRejection({ ...BASE, status: 429, body: "rate limited" }).kind
    ).toBe("unclassified");
    expect(
      classifyProviderRejection({ ...BASE, status: 500, body: "temperature" }).kind
    ).toBe("unclassified");
  });

  it("treats a 404 as retirement, not incapacity", () => {
    const result = classifyProviderRejection({ ...BASE, status: 404, body: "no such model" });
    expect(result.kind).toBe("model_retired");
  });
});

describe("learning is negative-only and expiring", () => {
  it("produces only `no` — there is no code path to a `yes`", () => {
    const results = [
      '{"detail":"Unsupported parameter: temperature"}',
      '{"detail":"Stream must be set to true"}'
    ].map((body) => classifyProviderRejection({ ...BASE, status: 400, body }));
    for (const result of results) {
      if (result.kind !== "capability") throw new Error("expected a capability classification");
      expect(result.observation.value).toBe("no");
    }
  });

  it("expires after the probe TTL so a vendor that fixes their API is not punished forever", () => {
    const observed = Date.parse(BASE.observedAt);
    const observation = {
      endpointRef: "openai/codex",
      modelId: "gpt-5.6-terra",
      capability: "temperature" as const,
      value: "no" as const,
      observedAt: BASE.observedAt,
      note: "n"
    };
    expect(isObservationExpired(observation, observed + PROBE_TTL_MS - 1)).toBe(false);
    expect(isObservationExpired(observation, observed + PROBE_TTL_MS + 1)).toBe(true);
    expect(liveObservations([observation], observed + PROBE_TTL_MS + 1)).toEqual([]);
  });

  it("treats an unparseable timestamp as expired rather than as permanent", () => {
    expect(
      isObservationExpired(
        {
          endpointRef: "e",
          modelId: "m",
          capability: "temperature",
          value: "no",
          observedAt: "not-a-date",
          note: "n"
        },
        Date.now()
      )
    ).toBe(true);
  });
});

describe("the loop actually closes", () => {
  // The catalog grants temperature for this model; the probe is what takes it away.
  const catalogued = () =>
    createBuiltinModelRegistry().withModels(
      modelDescriptorsFromCatalog(
        { groq: { models: { "openai/gpt-oss-20b": { temperature: true } } } },
        "groq",
        "groq",
        "2026-07-26"
      )
    );

  it("a classified rejection, fed back, changes the next resolution", () => {
    const before = catalogued().resolveRoute({
      ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" }
    });
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    expect(before.route.capabilities.temperature.value).toBe("yes");

    const classified = classifyProviderRejection({
      providerId: "groq",
      endpointId: "api",
      modelId: "openai/gpt-oss-20b",
      status: 400,
      body: '{"error":{"message":"Unsupported parameter: temperature"}}',
      observedAt: "2026-07-26T12:00:00.000Z"
    });
    if (classified.kind !== "capability") throw new Error("expected a capability classification");

    const after = catalogued()
      .withObservations([classified.observation])
      .resolveRoute({ ref: { providerId: "groq", modelId: "openai/gpt-oss-20b" } });
    expect(after.ok).toBe(true);
    if (!after.ok) return;
    expect(after.route.capabilities.temperature.value).toBe("no");
    expect(after.route.capabilities.temperature.source).toBe("probe");
  });
});
