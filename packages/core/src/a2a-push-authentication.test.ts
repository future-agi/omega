import { beforeEach, describe, expect, it, vi } from "vitest";

// Count the constant-time comparisons the push check makes, without changing what they return.
const crypto = vi.hoisted(() => ({ timingSafeEqualCalls: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    timingSafeEqual: (left: NodeJS.ArrayBufferView, right: NodeJS.ArrayBufferView) => {
      crypto.timingSafeEqualCalls += 1;
      return actual.timingSafeEqual(left, right);
    }
  };
});

const { verifyA2APushNotification } = await import("./index.js");

/**
 * Push notification authentication (audit F-L11-11, probe p05b). A receiver config that names only a
 * scheme carries nothing to compare a credential with, so it cannot authenticate a delivery.
 */

const payload = { task: { id: "task-1", contextId: "ctx-1", status: { state: "completed" }, kind: "task" } };
const schemeOnly = [{ id: "primary", taskId: "task-1", authentication: { scheme: "Bearer" } }];
const codes = (report: { issues: readonly { code: string }[] }): string[] => report.issues.map((issue) => issue.code);

beforeEach(() => {
  crypto.timingSafeEqualCalls = 0;
});

describe("verifyA2APushNotification authentication", () => {
  it("requireAuthentication with a scheme-only config refuses any bearer token: authentication_unconfigured (probe p05b)", () => {
    const report = verifyA2APushNotification({
      payload,
      configs: schemeOnly,
      headers: { authorization: "Bearer attacker-made-this-up" },
      requireAuthentication: true
    });
    expect(report).toMatchObject({ ok: false, recommendedStatus: 401 });
    expect(codes(report)).toEqual(["authentication_unconfigured"]);
  });

  it("by default (requireAuthentication unset) a scheme-only config refuses any bearer token: authentication_unconfigured", () => {
    const report = verifyA2APushNotification({ payload, configs: schemeOnly, headers: { authorization: "Bearer attacker-made-this-up" } });
    expect(report).toMatchObject({ ok: false, recommendedStatus: 401, authenticated: false });
    expect(codes(report)).toEqual(["authentication_unconfigured"]);
  });

  it("by default a delivery with no configs to check it against is refused: authentication_required", () => {
    const report = verifyA2APushNotification({ payload, headers: { authorization: "Bearer attacker-made-this-up" } });
    expect(report).toMatchObject({ ok: false, acknowledged: false, recommendedStatus: 401, authenticated: false });
    expect(codes(report)).toEqual(["authentication_required"]);
    expect(report.interactionTrace).toBeUndefined();
  });

  it("requireAuthentication: false is the opt-out: no configs, or a scheme-only config, is accepted as before, reported as not authenticated", () => {
    const noConfigs = verifyA2APushNotification({ payload, requireAuthentication: false });
    expect(noConfigs).toMatchObject({ ok: true, recommendedStatus: 202, authenticated: false, issues: [] });
    expect(noConfigs.interactionTrace).toBeDefined();
    const report = verifyA2APushNotification({ payload, configs: schemeOnly, headers: { authorization: "Bearer anything" }, requireAuthentication: false });
    expect(report).toMatchObject({ ok: true, recommendedStatus: 202, authenticated: false });
  });

  it("requireAuthentication: false turns off only the nothing-to-check refusal: wrong credentials, a wrong token and a token beside a scheme-only authentication are refused either way", () => {
    const cases = [
      [[{ id: "primary", taskId: "task-1", authentication: { scheme: "Bearer", credentials: "s3cret" } }], "authentication_credentials_mismatch"],
      [[{ id: "primary", taskId: "task-1", token: "receiver-token" }], "token_mismatch"],
      [[{ ...schemeOnly[0]!, token: "receiver-token" }], "token_mismatch"]
    ] as const;
    for (const [configs, code] of cases) {
      for (const requireAuthentication of [false, true]) {
        const report = verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer attacker-made-this-up" }, requireAuthentication });
        expect(report).toMatchObject({ ok: false, recommendedStatus: 401, authenticated: false });
        expect(codes(report)).toEqual([code]);
      }
    }
  });

  it.each([
    ["no Authorization header", {}, "authentication_missing"],
    ["another scheme", { authorization: "Basic YXR0YWNrZXI6eA==" }, "authentication_scheme_mismatch"]
  ] as const)("a scheme-only config refuses a delivery with %s, with or without requireAuthentication", (_label, headers, code) => {
    for (const requireAuthentication of [false, true]) {
      const report = verifyA2APushNotification({ payload, configs: schemeOnly, headers, requireAuthentication });
      expect(report).toMatchObject({ ok: false, recommendedStatus: 401 });
      expect(codes(report)[0]).toBe(code);
    }
  });

  it("a token beside a scheme-only authentication is checked", () => {
    const configs = [{ ...schemeOnly[0]!, token: "receiver-token" }];
    const wrong = verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer attacker-made-this-up" }, requireAuthentication: true });
    expect(codes(wrong)).toEqual(["token_mismatch"]);
    const right = verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer receiver-token" }, requireAuthentication: true });
    expect(right).toMatchObject({ ok: true, authenticated: true });
  });

  it("matching credentials authenticate the delivery", () => {
    const configs = [{ id: "primary", taskId: "task-1", authentication: { scheme: "Bearer", credentials: "s3cret" } }];
    expect(verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer s3cret" }, requireAuthentication: true }))
      .toMatchObject({ ok: true, authenticated: true });
    expect(codes(verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer s3cre" } })))
      .toEqual(["authentication_credentials_mismatch"]);
  });

  it("compares credentials with timingSafeEqual", () => {
    const configs = [{ id: "primary", taskId: "task-1", authentication: { scheme: "Bearer", credentials: "s3cret" } }];
    verifyA2APushNotification({ payload, configs, headers: { authorization: "Bearer wrong-length-guess" } });
    expect(crypto.timingSafeEqualCalls).toBeGreaterThan(0);
  });

  it("compares the receiver token with timingSafeEqual", () => {
    const configs = [{ id: "primary", taskId: "task-1", token: "receiver-token" }];
    verifyA2APushNotification({ payload, configs, headers: { "x-a2a-push-token": "wrong-length-guess" } });
    expect(crypto.timingSafeEqualCalls).toBeGreaterThan(0);
  });
});
