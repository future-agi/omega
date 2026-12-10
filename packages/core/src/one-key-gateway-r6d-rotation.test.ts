import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, resetKnownSecretValuesSourcesForTests } from "./index.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import type { ModelRequest } from "./types.js";

// Public, synthetic test literals. No real credential or live request is used.
const FIRST = "sk-agentcc-r6d-first-public-fixture";
const NEXT = "sk-agentcc-r6d-next-public-fixture";
const SPEC = "futureagi:openai/gpt-4o-mini";
const request = (): ModelRequest => ({ agent: { name: "r6d-rotation", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
afterEach(() => { resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("r6d evidence uses the dispatched credential snapshot during rotation", () => {
  for (const method of ["generate", "stream"] as const) {
    it.each(["typed", "no-code"] as const)(`${method}: %s response cannot echo the retired attempt credential`, async kind => {
      const env = { AGENTCC_API_KEY: FIRST, AGENTCC_BASE_URL: "https://onekey-r6d-rotation.example.invalid/v1" };
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        // The request already owns FIRST. A lazy env source now knows only NEXT.
        env.AGENTCC_API_KEY = NEXT;
        return new Response(JSON.stringify({ error: { ...(kind === "typed" ? { code: "permission_denied" } : {}), metadata: { dispatched: false } } }), {
          status: kind === "typed" ? 403 : 503,
          headers: { "x-agentcc-dispatched": "true", "x-agentcc-request-id": FIRST, "x-agentcc-client-request-id": encodeURIComponent(FIRST) }
        });
      });
      const onRetry = vi.fn();
      const provider = createProviderFromModel(SPEC, { env, fetch, retry: { maxRetries: 1, sleep: async () => undefined, onRetry } });
      let error: unknown;
      try {
        if (method === "generate") await provider.generate(request());
        else for await (const _event of provider.stream!(request())) { /* consume */ }
      } catch (caught) { error = caught; }
      expect(error).toMatchObject({ gatewayEvidence: { dispatched: true }, replaySafe: false });
      const evidence = (error as { gatewayEvidence?: unknown }).gatewayEvidence;
      expect(evidence).toEqual({ dispatched: true });
      expect(Object.isFrozen(evidence)).toBe(true);
      expect(JSON.stringify(evidence)).not.toContain(FIRST);
      expect(JSON.stringify(evidence)).not.toContain(NEXT);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(onRetry).not.toHaveBeenCalled();
    });
  }
});
