import { describe, expect, expectTypeOf, it } from "vitest";

import type { OmegaApiPromise, OmegaRequestInit, OmegaTransport } from "./client.js";
import {
  ARTIFACTS_CLIENT_SURFACE,
  OmegaArtifactsResource,
  type OmegaArtifactShareRecord,
  type OmegaDeliverableComparison,
  type OmegaDeliverableVersion,
  type OmegaDeliverableVersionList
} from "./artifacts.js";

function recordingTransport(): { readonly transport: OmegaTransport; readonly calls: OmegaRequestInit[] } {
  const calls: OmegaRequestInit[] = [];
  return {
    calls,
    transport: {
      request<T = unknown>(init: OmegaRequestInit): OmegaApiPromise<T> {
        calls.push(init);
        return Promise.resolve({}) as unknown as OmegaApiPromise<T>;
      },
      requestRaw(): Promise<Response> {
        return Promise.resolve(new Response());
      }
    }
  };
}

describe("artifacts SDK", () => {
  it("locks the complete artifact route surface, including share lifecycle management", () => {
    expect(Object.values(ARTIFACTS_CLIENT_SURFACE.artifacts)).toEqual([
      { method: "POST", path: "/workspace/artifacts" },
      { method: "POST", path: "/workspace/artifacts" },
      { method: "GET", path: "/workspace/artifacts" },
      { method: "GET", path: "/workspace/artifacts/:id" },
      { method: "GET", path: "/workspace/artifacts/:id/versions" },
      { method: "POST", path: "/workspace/artifacts/compare" },
      { method: "GET", path: "/workspace/artifacts/:id/html", stream: true },
      { method: "GET", path: "/workspace/artifacts/:id/export", stream: true },
      { method: "POST", path: "/workspace/artifacts/:id/share" },
      { method: "GET", path: "/workspace/artifacts/:id/shares" },
      { method: "DELETE", path: "/workspace/artifacts/:id/shares/:shareId" },
      { method: "GET", path: "/workspace/artifacts/shared/:token" }
    ]);
  });

  it("sends parent-aware saves plus bounded version-list and compare requests", async () => {
    const { transport, calls } = recordingTransport();
    const artifacts = new OmegaArtifactsResource(transport);
    await artifacts.saveVersion(
      { kind: "sheet", spec: { revision: 2 }, parentId: "sha256/parent", title: "Forecast" },
      { idempotencyKey: "save-v2" }
    );
    await artifacts.versions("sha256/current value", { limit: 20 }, { timeout: 5000 });
    await artifacts.compare(
      { baseId: "sha256/base", targetId: "sha256/target", maxChanges: 40 },
      { maxRetries: 0 }
    );

    expect(calls).toEqual([
      {
        method: "POST",
        path: "/workspace/artifacts",
        body: { kind: "sheet", spec: { revision: 2 }, parentId: "sha256/parent", title: "Forecast" },
        idempotencyKey: "save-v2"
      },
      {
        method: "GET",
        path: "/workspace/artifacts/sha256%2Fcurrent%20value/versions",
        query: { limit: 20 },
        timeout: 5000
      },
      {
        method: "POST",
        path: "/workspace/artifacts/compare",
        body: { baseId: "sha256/base", targetId: "sha256/target", maxChanges: 40 },
        maxRetries: 0
      }
    ]);
  });

  it("encodes artifact/share ids and forwards request options to list and revoke", async () => {
    const { transport, calls } = recordingTransport();
    const artifacts = new OmegaArtifactsResource(transport);
    await artifacts.listShares("sha256/a b", { timeout: 1234 });
    await artifacts.revokeShare("sha256/a b", "share/one", { idempotencyKey: "revoke-one", maxRetries: 0 });

    expect(calls).toEqual([
      { method: "GET", path: "/workspace/artifacts/sha256%2Fa%20b/shares", timeout: 1234 },
      {
        method: "DELETE",
        path: "/workspace/artifacts/sha256%2Fa%20b/shares/share%2Fone",
        idempotencyKey: "revoke-one",
        maxRetries: 0
      }
    ]);
  });

  it("provides typed lifecycle defaults with custom-result escape hatches", () => {
    const { transport } = recordingTransport();
    const artifacts = new OmegaArtifactsResource(transport);
    expectTypeOf(artifacts.listShares("artifact")).toEqualTypeOf<
      OmegaApiPromise<{ shares: OmegaArtifactShareRecord[] }>
    >();
    expectTypeOf(artifacts.revokeShare("artifact", "share")).toEqualTypeOf<
      OmegaApiPromise<{ share: OmegaArtifactShareRecord }>
    >();
    expectTypeOf(artifacts.listShares<{ custom: true }>("artifact")).toEqualTypeOf<
      OmegaApiPromise<{ custom: true }>
    >();
    expectTypeOf(artifacts.saveVersion({ kind: "sheet", spec: {}, parentId: "artifact" })).toEqualTypeOf<
      OmegaApiPromise<{ artifact: import("./artifacts.js").OmegaDeliverableArtifact; version: OmegaDeliverableVersion }>
    >();
    expectTypeOf(artifacts.versions("artifact")).toEqualTypeOf<
      OmegaApiPromise<{ versions: OmegaDeliverableVersionList }>
    >();
    expectTypeOf(artifacts.compare({ baseId: "a", targetId: "b" })).toEqualTypeOf<
      OmegaApiPromise<{ comparison: OmegaDeliverableComparison }>
    >();
  });
});
