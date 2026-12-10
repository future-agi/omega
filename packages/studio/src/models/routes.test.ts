// The registered route, with only its entry/execution and reply boundaries supplied; no provider calls.
import { ProviderRegistry } from "@omega/core";
import * as protocol from "@omega/studio-protocol";
import { describe, expect, it, vi } from "vitest";
import * as routes from "../routes/index.js";
import type { StudioRouteContext } from "../routes/route.js";

function registry(...ids: string[]): ProviderRegistry {
  const providers = new ProviderRegistry();
  for (const id of ids) providers.register({ id, supports: ["text"], generate: async () => { throw new Error("Listing must not call a provider"); } });
  return providers;
}

function request(query = "", fixtures: ReadonlyMap<string, unknown> = new Map(), defaultEntryId: string | undefined = "primary") {
  const route = routes.STUDIO_ROUTES.find((item) => item.method === "GET" && item.path === "/studio/v1/models");
  // BASE fails this assertion in each route test, not at import/collection.
  expect(route, "GET /studio/v1/models must be registered").toBeDefined();
  const json = vi.fn();
  const context = {
    url: new URL(`http://localhost/studio/v1/models${query}`), params: {}, reply: { json },
    state: {
      defaultEntryId,
      entries: new Map(["primary", "other", "empty", "declared-only"].map((id) => [id, {
        id, body: { fixture: { app: { providers: registry("declaration:not-executing") } } }
      }])),
      executions: new Map([...fixtures].map(([id, fixture]) => [id, { fixture }])),
      // Credential metadata is a deliberate trap: it is not a model catalogue.
      calls: { keys: { statuses: () => { throw new Error("Must not infer models from credentials"); } } }
    }
  } as unknown as StudioRouteContext;
  return {
    route: route!, context,
    read: async (): Promise<protocol.StudioModels> => {
      await route!.handle(context);
      expect(json).toHaveBeenCalledTimes(1);
      expect(json.mock.calls[0]?.[0]).toBe(200);
      return json.mock.calls[0]?.[1] as protocol.StudioModels;
    }
  };
}

const model = (id: string, provider: string) => ({ id, provider, displayName: id, available: true });

describe("GET /studio/v1/models", () => {
  it("returns only registered ids in lookup order, with the first registry winning duplicates", async () => {
    const fixture = {
      app: { providers: registry("custom:z", "shared:model"), runtime: { providers: registry("runtime/a", "shared:model") } },
      runnerOptions: { runtime: { providers: registry("runner:last", "custom:z", "runtime/a") } }
    };
    const result = await request("?entryId=primary", new Map([["primary", fixture], ["other", { app: { providers: registry("other:only") } }]])).read();
    expect(result).toEqual({ models: [model("custom:z", "custom"), model("shared:model", "shared"), model("runtime/a", "runtime"), model("runner:last", "runner")] });
  });

  it("uses state.defaultEntryId when entryId is omitted", async () => {
    const fixtures = new Map([
      ["primary", { app: { providers: registry("primary:first") } }],
      ["other", { app: { providers: registry("other:chosen") } }]
    ]);
    expect(await request("", fixtures, "other").read()).toEqual({ models: [model("other:chosen", "other")] });
  });

  it("uses an explicit entryId instead of the default entry", async () => {
    const fixtures = new Map([
      ["primary", { app: { providers: registry("primary:first") } }],
      ["other", { app: { providers: registry("other:chosen") } }]
    ]);
    expect(await request("?entryId=other", fixtures).read()).toEqual({ models: [model("other:chosen", "other")] });
  });

  it("returns runtime and bare-runner registrations when the app has no registry", async () => {
    const fixtures = new Map<string, unknown>([
      ["primary", { app: { runtime: { providers: registry("runtime:only") } } }],
      ["other", { runnerOptions: { runtime: { providers: registry("runner:only") } } }]
    ]);
    expect(await request("?entryId=primary", fixtures).read()).toEqual({ models: [model("runtime:only", "runtime")] });
    expect(await request("?entryId=other", fixtures).read()).toEqual({ models: [model("runner:only", "runner")] });
  });

  it("returns an empty list for an entry with no providers", async () => {
    const fixtures = new Map([["empty", { app: { providers: registry() } }]]);
    expect(await request("?entryId=empty", fixtures).read()).toEqual({ models: [] });
  });

  it("does not enumerate a declaration's fixture when no execution registered it", async () => {
    expect(await request("?entryId=declared-only").read()).toEqual({ models: [] });
  });

  it("returns an empty list when no default entry exists", async () => {
    const call = request();
    const state = { ...call.context.state, defaultEntryId: undefined };
    const json = vi.fn();
    await call.route.handle({ ...call.context, state, reply: { ...call.context.reply, json } });
    expect(json).toHaveBeenCalledWith(200, { models: [] });
  });

  it("returns the existing entry_not_found protocol error for an unknown entryId", async () => {
    const call = request("?entryId=missing%2Fentry");
    const outcome = await Promise.resolve().then(() => call.route.handle(call.context)).then(() => undefined, (error: unknown) => error);
    expect(outcome).toBeInstanceOf(protocol.StudioProtocolError);
    const error = outcome as protocol.StudioProtocolError;
    expect(error.status).toBe(404);
    expect(error.toJSON()).toEqual({ error: {
      code: "entry_not_found", message: 'No entry has the id "missing/entry"', details: { entryId: "missing/entry" }
    } });
  });

  it("returns the exported StudioModels shape accepted by the protocol schema", async () => {
    const body: protocol.StudioModels = await request("", new Map([["primary", { app: { providers: registry("local:model") } }]])).read();
    const schema = protocol.STUDIO_COMPONENT_SCHEMAS.StudioModels;
    expect(schema).toBeDefined();
    expect(protocol.validateStudioJsonSchema(schema!, body, { components: { schemas: protocol.STUDIO_COMPONENT_SCHEMAS } })).toEqual([]);
    expect(body.models[0]).toEqual(model("local:model", "local"));
  });
});
