import { describe, expect, it } from "vitest";
import {
  classifyProviderFailoverError,
  createResilientProviderRouter,
  detectSilentEffortDrop,
  type ProviderFailoverEvent,
} from "./resilient-provider-router.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

function makeProvider(
  id: string,
  handler: (req: ModelRequest) => Promise<ModelResponse>,
): ModelProvider {
  return {
    id,
    supports: ["text"],
    generate: handler,
  };
}

const baseReq: ModelRequest = {
  messages: [{ role: "user", content: "Solve the task" }],
};

describe("resilient-provider-router", () => {
  it("fails over transparently on 429 rate-limit and cools down the primary provider", async () => {
    let clock = 1_000;
    const events: ProviderFailoverEvent[] = [];
    let primaryCalls = 0;
    let backupCalls = 0;

    const primary = makeProvider("primary", async () => {
      primaryCalls += 1;
      const err = new Error("HTTP 429 model_cooldown") as Error & { status?: number };
      err.status = 429;
      throw err;
    });
    const backup = makeProvider("backup", async () => {
      backupCalls += 1;
      return { content: "backup-ok" };
    });

    const router = createResilientProviderRouter([primary, backup], {
      cooldownMs: 30_000,
      now: () => clock,
      onFailover: (e) => events.push(e),
    });

    const res1 = await router.generate(baseReq);
    expect(res1.content).toBe("backup-ok");
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe("rate_limit_429");
    expect(router.getCooldowns().get("primary")).toBe(31_000);

    // Second call during cooldown skips primary directly!
    clock = 10_000;
    const res2 = await router.generate(baseReq);
    expect(res2.content).toBe("backup-ok");
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(2);

    // Resetting cooldown re-enables primary
    router.resetCooldown("primary");
    expect(router.getCooldowns().size).toBe(0);
  });

  it("fails over on 403/503 transient outage and provider refusal errors", async () => {
    const events: ProviderFailoverEvent[] = [];
    const p1 = makeProvider("oauth-pool", async () => {
      const err = new Error("HTTP 403 OAuth authentication is currently not allowed") as Error & {
        status?: number;
      };
      err.status = 403;
      throw err;
    });
    const p2 = makeProvider("refusing-pool", async () => {
      throw new Error("Request blocked by safety policy content filter");
    });
    const p3 = makeProvider("healthy-pool", async () => ({ content: "rescued-ok" }));

    const router = createResilientProviderRouter([p1, p2, p3], {
      onFailover: (e) => events.push(e),
    });

    const res = await router.generate(baseReq);
    expect(res.content).toBe("rescued-ok");
    expect(events.map((e) => e.reason)).toEqual(["transient_403_503", "provider_refusal"]);
  });

  it("detects silent reasoningTokens === 0 effort drops on high-effort turns and fails over", async () => {
    const events: ProviderFailoverEvent[] = [];
    const dropped = makeProvider("dropped-effort", async () => ({
      content: "shallow answer",
      usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 0 } as ModelResponse["usage"],
    }));
    const healthy = makeProvider("deep-effort", async () => ({
      content: "deep verified answer",
      usage: {
        inputTokens: 100,
        outputTokens: 200,
        reasoningTokens: 450,
      } as ModelResponse["usage"],
    }));

    const highEffortReq = {
      ...baseReq,
      reasoningEffort: "high",
    } as ModelRequest;

    expect(
      detectSilentEffortDrop(
        {
          content: "shallow",
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            reasoningTokens: 0,
          } as ModelResponse["usage"],
        },
        highEffortReq,
      ),
    ).toBe(true);

    const router = createResilientProviderRouter([dropped, healthy], {
      onFailover: (e) => events.push(e),
    });
    const res = await router.generate(highEffortReq);
    expect(res.content).toBe("deep verified answer");
    expect(events).toHaveLength(1);
    expect(events[0]?.reason).toBe("effort_drop");
  });

  it("does not fail over on non-retryable client errors", async () => {
    expect(classifyProviderFailoverError(new Error("Invalid JSON schema")).retryable).toBe(false);
    const p1 = makeProvider("p1", async () => {
      throw new Error("Invalid JSON schema");
    });
    const p2 = makeProvider("p2", async () => ({ content: "never" }));
    const router = createResilientProviderRouter([p1, p2]);
    await expect(router.generate(baseReq)).rejects.toThrow(/Invalid JSON schema/);
  });
});
