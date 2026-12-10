// The models listing says which leg each model takes (Core's describeModelRoute, from the environment's presence only):
// gateway (Future AGI credits), vendor (the vendor's own key) or native; never a key, a prefix or any value.
import { ProviderRegistry } from "@omega/core";
import * as protocol from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import * as routes from "../routes/index.js";
import type { StudioRouteContext } from "../routes/route.js";

// Built at run time so no credential-shaped literal sits in this file.
const GATEWAY_KEY = ["sk", "agentcc", "leg-test-key-must-not-be-listed-0042"].join("-");
const VENDOR_KEY = ["vendor", "key", "must", "not", "be", "listed"].join("-");

function registry(...ids: string[]): ProviderRegistry {
  const providers = new ProviderRegistry();
  for (const id of ids) providers.register({ id, supports: ["text"], generate: async () => { throw new Error("Listing must not call a provider"); } });
  return providers;
}

async function list(env: NodeJS.ProcessEnv, ...ids: string[]): Promise<protocol.StudioModels> {
  const route = routes.STUDIO_ROUTES.find((item) => item.method === "GET" && item.path === "/studio/v1/models")!;
  const json = vi.fn();
  const context = {
    url: new URL("http://localhost/studio/v1/models?entryId=primary"), params: {}, reply: { json },
    state: {
      defaultEntryId: "primary",
      entries: new Map([["primary", { id: "primary", body: {} }]]),
      executions: new Map([["primary", { fixture: { app: { providers: registry(...ids) } } }]]),
      calls: { keys: { check: { env }, oneKeyRoute: true } }
    }
  } as unknown as StudioRouteContext;
  await route.handle(context);
  return json.mock.calls[0]?.[1] as protocol.StudioModels;
}
const legOf = (models: protocol.StudioModels, id: string): unknown => {
  const row = models.models.find((item) => item.id === id);
  return row !== undefined && Object.hasOwn(row, "leg") ? (row as { leg?: unknown }).leg : undefined;
};

describe("the models listing's leg", () => {
  it("the models listing says gateway for a model that goes through the one-key gateway and never includes a key", async () => {
    const result = await list({ AGENTCC_API_KEY: GATEWAY_KEY }, "openai:gpt-5-mini");
    expect(legOf(result, "openai:gpt-5-mini")).toBe("gateway");
    const text = JSON.stringify(result);
    expect(text).not.toContain(GATEWAY_KEY);
    expect(text).not.toContain("sk-agentcc");
  });

  it("a vendor key makes the leg vendor", async () => {
    const result = await list({ AGENTCC_API_KEY: GATEWAY_KEY, OPENAI_API_KEY: VENDOR_KEY }, "openai:gpt-5-mini");
    expect(legOf(result, "openai:gpt-5-mini")).toBe("vendor");
    expect(JSON.stringify(result)).not.toContain(VENDOR_KEY);
    // A native-protocol vendor with no gateway key says native.
    expect(legOf(await list({ COHERE_API_KEY: VENDOR_KEY }, "cohere:command"), "cohere:command")).toBe("native");
  });

  it("a describe that throws omits leg", async () => {
    // Control: with a real gateway key the same model has a leg, so the omissions below are the throw, not a missing feature.
    expect(legOf(await list({ AGENTCC_API_KEY: GATEWAY_KEY }, "openai:gpt-5-mini"), "openai:gpt-5-mini")).toBe("gateway");
    // A gateway-shaped variable that is not a gateway key makes Core throw; an unknown vendor and a bare id have no vendor route here.
    const result = await list({ AGENTCC_API_KEY: "not-a-gateway-key" }, "openai:gpt-5-mini", "custom:z", "runtime/a");
    for (const id of ["openai:gpt-5-mini", "custom:z", "runtime/a"]) {
      const row = result.models.find((item) => item.id === id)!;
      expect(row).toBeDefined();
      expect(Object.hasOwn(row, "leg")).toBe(false);
    }
  });
});
