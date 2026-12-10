// @vitest-environment node
// A managed provider (Core's gateway provider) refuses in Core's words; Try shows Studio's words by error.code.
// Synthetic providers only; no live traffic.
import { describe, expect, it } from "vitest";
import { ModelProviderHttpError, type ModelProvider } from "@omega/core";
import type { StudioWorkflowFixture } from "../server.js";
import { studioTryModel, type StudioTryModelRequest } from "./try-model.js";

const MODEL = "futureagi:openai/gpt-4o-mini";
const KEY = ["sk", "agentcc", "managed-refusal-not-real"].join("-");
const request: StudioTryModelRequest = {
  entryId: "entry", model: MODEL, agent: { id: "try-agent", model: MODEL } as StudioTryModelRequest["agent"],
  messages: [{ role: "user", content: "Synthetic prompt" }], tools: [], timeoutMs: 1000
};

/** What Core's gateway provider throws: an HTTP error carrying the gateway's own error.code. */
const refusal = (status: number, gatewayCode: string, reason: string) =>
  Object.assign(new ModelProviderHttpError(`The gateway refused this request. (${status} ${gatewayCode}) ${reason} ${KEY}`, status), { gatewayCode, reason, code: "ONE_KEY_GATEWAY_REFUSED" });

async function tryWith(error: Error, managedProvider = true) {
  const chosen = Object.assign({ id: MODEL, supports: ["text"] as const, generate: async () => { throw error; } }, managedProvider ? { billingSource: "managed" as const } : {}) as unknown as ModelProvider;
  const app = { providers: { has: () => true, get: () => chosen } };
  return studioTryModel({ app } as unknown as StudioWorkflowFixture, request, { env: { AGENTCC_API_KEY: KEY } });
}

describe("a managed provider's refusals reach Try in plain words", () => {
  it("a managed provider's 402 credits refusal says Out of Future AGI credits in Try", async () => {
    for (const code of ["managed_credits_exhausted"]) {
      const reply = await tryWith(refusal(402, code, "redis_unavailable"));
      expect(reply).toMatchObject({ ok: false, reason: "failed" });
      expect(JSON.stringify(reply)).toContain("Out of Future AGI credits");
      expect(JSON.stringify(reply)).not.toContain("redis_unavailable");
      expect(JSON.stringify(reply)).not.toContain(KEY);
    }
  });

  it("a managed provider's 404 managed_models_disabled says managed models are disabled in Try", async () => {
    const reply = await tryWith(refusal(404, "managed_models_disabled", "org_setting"));
    expect(reply).toMatchObject({ ok: false, reason: "failed" });
    expect(JSON.stringify(reply)).toMatch(/Managed models are disabled/);
    expect(JSON.stringify(reply)).not.toContain("org_setting");
  });

  it("a managed provider's 503 managed_billing_unavailable says billing is temporarily unavailable in Try", async () => {
    for (const reason of ["account_state_missing", "redis_unavailable"]) {
      const reply = await tryWith(refusal(503, "managed_billing_unavailable", reason));
      expect(reply).toEqual(expect.objectContaining({ ok: false, reason: "failed", message: "Future AGI billing is temporarily unavailable; retry shortly." }));
      expect(JSON.stringify(reply)).not.toContain(reason);
    }
  });

  it("leaves a project's own (not managed) provider's failure as it was", async () => {
    const reply = await tryWith(refusal(402, "managed_credits_exhausted", "x"), false);
    expect(JSON.stringify(reply)).toContain("The gateway refused this request.");
  });
});
