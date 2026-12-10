// The managed options omega deploy rollback and scale --local-docker pass the deployer, read from the deployment record.
import { describe, expect, it, vi } from "vitest";
import { frontManagedRevision } from "./deploy-local-management.js";

const local = vi.hoisted(() => ({ record: undefined as unknown }));
vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return { ...actual, readLocalRecord: () => local.record };
});

const receipt = { committedAdmissionGeneration: 4 };
const base = { schema: "omega-local-deployment/1", name: "sample", current: 1, revisions: [] };
const of = (record: unknown) => { local.record = record; return frontManagedRevision("/project", "sample"); };
const MANAGED = { managedRevision: { expectedAdmissionGeneration: 4, frontCutover: true } };

describe("frontManagedRevision", () => {
  it("a committed managed receipt gives a managed front cutover with or without a front", () => {
    expect(of({ ...base, managed: { receipt } })).toEqual(MANAGED);
    expect(of({ ...base, managed: { receipt }, front: { generation: 1 } })).toEqual(MANAGED);
    expect(of({ ...base, managed: { receipt: { committedAdmissionGeneration: 0 } } })).toEqual({ managedRevision: { expectedAdmissionGeneration: 0, frontCutover: true } });
  });

  it("an unmanaged, stopped or malformed record gives none", () => {
    expect(of(undefined)).toEqual({});
    expect(of(base)).toEqual({});
    expect(of({ ...base, front: { generation: 1 } })).toEqual({});
    expect(of({ ...base, managed: { receipt }, stopped: { at: "2026-11-20T00:00:00.000Z" } })).toEqual({});
    expect(of({ ...base, managed: { receipt }, front: { generation: 1 }, stopped: { at: "2026-11-20T00:00:00.000Z" } })).toEqual({});
    for (const generation of [-1, 1.5, "4", Number.MAX_SAFE_INTEGER + 1]) expect(of({ ...base, managed: { receipt: { committedAdmissionGeneration: generation } } })).toEqual({});
  });

  it("an inherited or getter managed field gives none, and a getter is not read", () => {
    expect(of(Object.assign(Object.create({ managed: { receipt } }), base))).toEqual({});
    let read = false;
    const getter = Object.defineProperty({ ...base, front: { generation: 1 } }, "managed", { enumerable: true, get: () => { read = true; return { receipt }; } });
    expect(of(getter)).toEqual({});
    expect(read).toBe(false);
    expect(of({ ...base, front: { generation: 1 }, managed: Object.defineProperty({}, "receipt", { enumerable: true, get: () => receipt }) })).toEqual({});
  });
});
