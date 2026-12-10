import { describe, expect, it } from "vitest";
import { parseDeploymentView } from "./protocol.js";

// Candidate EE operation-view contract. No sibling checkout is imported or required by these tests.
const BASE = { id: "dep-123", name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null };
const OPERATION = {
  id: "del-0123456789abcdef", kind: "delete", status: "failed", idempotencyKey: "fixed-fake-delete-intent",
  error: "fixture-safe-delete-reason", errorCode: "delete_failed"
};
const PRIVATE = "fixed-fake-private-diagnostic";
function deletion(value: unknown): unknown {
  // The production type does not expose deletion yet: assertion failure, not a missing-export/type failure.
  return Reflect.get(parseDeploymentView(value), "deletion");
}

describe("allowlisted optional deployment deletion metadata", () => {
  it("keeps legacy views unchanged when no deletion was supplied", () => {
    expect(parseDeploymentView(BASE)).toEqual(BASE);
    expect(Object.hasOwn(parseDeploymentView(BASE), "deletion")).toBe(false);
  });

  it("preserves explicit null when no delete has run", () => {
    expect(parseDeploymentView({ ...BASE, deletion: null })).toEqual({ ...BASE, deletion: null });
  });

  it.each(["deleting", "failed", "completed"])("preserves the %s operation identity and status", (status) => {
    const { error: _error, errorCode: _code, ...identity } = OPERATION;
    const operation = status === "failed" ? OPERATION : { ...identity, status };
    expect(deletion({ ...BASE, deletion: operation })).toMatchObject(operation);
  });

  it("retains the public error/code but never arbitrary nested diagnostic or credential fields", () => {
    const parsed = parseDeploymentView({
      ...BASE, accessToken: PRIVATE, history: [PRIVATE], env: { FAKE: PRIVATE },
      deletion: { ...OPERATION, accessToken: PRIVATE, diagnostic: PRIVATE, actor: { bearer: PRIVATE }, result: { extra: PRIVATE } }
    });
    expect(Reflect.get(parsed, "deletion")).toMatchObject(OPERATION);
    expect(JSON.stringify(parsed)).not.toContain(PRIVATE);
    expect(parsed).not.toHaveProperty("accessToken");
  });

  it("ignores an inherited deletion field", () => {
    const input = Object.assign(Object.create({ deletion: OPERATION }), BASE);
    expect(parseDeploymentView(input)).toEqual(BASE);
  });

  it("does not surface inherited deletion errors", () => {
    const { error: _error, errorCode: _code, ...identity } = OPERATION;
    const input = Object.assign(Object.create({ error: PRIVATE, errorCode: PRIVATE }), identity);
    const parsed = parseDeploymentView({ ...BASE, deletion: input });
    expect(JSON.stringify(parsed)).not.toContain(PRIVATE);
  });

  it.each([
    { ...OPERATION, kind: "rotate" }, { ...OPERATION, status: "mystery" },
    { ...OPERATION, id: 7 }, { ...OPERATION, idempotencyKey: { private: PRIVATE } },
    { ...OPERATION, error: { private: PRIVATE } }, { ...OPERATION, errorCode: [PRIVATE] },
    [OPERATION], PRIVATE, 42
  ])("rejects or omits malformed deletion metadata instead of forwarding it: %j", (operation) => {
    // Optional metadata may be discarded or rejected; it must not become a trusted failure report.
    let parsed: unknown;
    try { parsed = deletion({ ...BASE, deletion: operation }); }
    catch (error) { expect(error).toBeInstanceOf(Error); return; }
    expect(parsed == null).toBe(true);
  });
});
