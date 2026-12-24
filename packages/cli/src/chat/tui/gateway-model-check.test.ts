import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bareGatewayModelId,
  checkGatewayModelPick,
  listGatewayModelIds,
} from "./gateway-model-check.js";

const GATEWAY_SWITCH = { kind: "switch", vendor: "gateway", modelId: "zzbogus" } as const;

describe("bareGatewayModelId", () => {
  it("names the id of a one-token /model that resolved to the gateway", () => {
    expect(bareGatewayModelId("zzbogus", GATEWAY_SWITCH)).toBe("zzbogus");
  });

  it("leaves the explicit gateway forms, other vendors and the picker alone", () => {
    expect(bareGatewayModelId("gateway zzbogus", GATEWAY_SWITCH)).toBeUndefined();
    expect(bareGatewayModelId("gateway/zzbogus", GATEWAY_SWITCH)).toBeUndefined();
    expect(bareGatewayModelId("gateway", { kind: "switch", vendor: "gateway" })).toBeUndefined();
    expect(
      bareGatewayModelId("gpt-5.5", { kind: "switch", vendor: "openai", modelId: "gpt-5.5" }),
    ).toBeUndefined();
    expect(bareGatewayModelId("zz", { kind: "picker" })).toBeUndefined();
  });
});

describe("checkGatewayModelPick", () => {
  it("refuses an id the gateway does not list and names the explicit form", () => {
    const pick = checkGatewayModelPick("zzbogus", [
      "vertex_ai/gemini-3.1-flash-lite",
      "stub-model",
    ]);
    expect(pick.ok).toBe(false);
    expect(!pick.ok && pick.note).toContain("/model gateway zzbogus");
  });

  it("accepts a listed id, fixing its case to the listed one", () => {
    expect(checkGatewayModelPick("stub-model", ["stub-model"])).toEqual({
      ok: true,
      modelId: "stub-model",
    });
    expect(checkGatewayModelPick("Stub-Model", ["stub-model"])).toEqual({
      ok: true,
      modelId: "stub-model",
    });
  });

  it("uses the id as typed when the list could not be read", () => {
    expect(checkGatewayModelPick("anything", undefined)).toEqual({ ok: true, modelId: "anything" });
  });
});

describe("listGatewayModelIds", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const emptyHome = (): NodeJS.ProcessEnv => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-gw-models-"));
    dirs.push(dir);
    return { HOME: dir, OMEGA_HOME: path.join(dir, ".omega") };
  };

  it("reads GET <base>/models from the env gateway with its key", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ data: [{ id: "stub-model" }, { id: "other" }, { nope: 1 }] }),
          { status: 200 },
        ),
    );
    const ids = await listGatewayModelIds({
      env: {
        ...emptyHome(),
        OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1/",
        OMEGA_MODEL_API_KEY: "test-key",
      },
      fetch: fetchFn as unknown as typeof fetch,
    });
    expect(ids).toEqual(["stub-model", "other"]);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://127.0.0.1:9/v1/models");
    expect((init.headers as Record<string, string>)["authorization"]).toBe("Bearer test-key");
  });

  it("gives undefined with no gateway, on an HTTP error, a thrown fetch or an empty list", async () => {
    const env = { ...emptyHome(), OMEGA_MODEL_BASE_URL: "http://127.0.0.1:9/v1" };
    expect(
      await listGatewayModelIds({ env: emptyHome(), fetch: vi.fn() as unknown as typeof fetch }),
    ).toBeUndefined();
    expect(
      await listGatewayModelIds({
        env,
        fetch: (async () => new Response("no", { status: 404 })) as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      await listGatewayModelIds({
        env,
        fetch: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      }),
    ).toBeUndefined();
    expect(
      await listGatewayModelIds({
        env,
        fetch: (async () => new Response(JSON.stringify({ data: [] }))) as typeof fetch,
      }),
    ).toBeUndefined();
  });
});
