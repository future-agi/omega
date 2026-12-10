import { describe, expect, it } from "vitest";
import { pickConfigurableHeaders } from "./configurable-headers.js";

const headers = {
  "x-user-tier": "gold", "X-Region": "eu", authorization: "Bearer synthetic-test-token", cookie: "sid=synthetic", "x-api-key": "synthetic-key",
  "x-omega-internal": "1", "x-omega-token": "synthetic", "x-secret-note": "hidden", "user-agent": "tests", "x-list": ["a", "b"]
};

describe("pickConfigurableHeaders", () => {
  it("copies matching headers under their lowercased names", () => {
    expect(pickConfigurableHeaders(headers, { includes: ["x-user-*", "x-region"] })).toEqual({ "x-user-tier": "gold", "x-region": "eu" });
  });
  it("joins a repeated header", () => {
    expect(pickConfigurableHeaders(headers, { includes: ["x-list"] })).toEqual({ "x-list": "a, b" });
  });
  it("never copies authorization, cookie, x-api-key or x-omega-*, even when an include names or matches them", () => {
    expect(pickConfigurableHeaders(headers, { includes: ["authorization", "cookie", "x-api-key", "x-omega-*", "x-*"] }))
      .toEqual({ "x-user-tier": "gold", "x-region": "eu", "x-secret-note": "hidden", "x-list": "a, b" });
  });
  it("drops what an exclude matches", () => {
    expect(pickConfigurableHeaders(headers, { includes: ["x-*"], excludes: ["x-secret-*", "x-list"] })).toEqual({ "x-user-tier": "gold", "x-region": "eu" });
  });
  it("copies nothing without includes, or without a configuration", () => {
    expect(pickConfigurableHeaders(headers, { excludes: ["x-a"] })).toEqual({});
    expect(pickConfigurableHeaders(headers, undefined)).toEqual({});
  });
  it("skips a value over 4096 characters and keeps at most 64 headers", () => {
    expect(pickConfigurableHeaders({ "x-big": "a".repeat(4097), "x-ok": "1" }, { includes: ["x-*"] })).toEqual({ "x-ok": "1" });
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`x-h${index}`, "v"]));
    expect(Object.keys(pickConfigurableHeaders(many, { includes: ["x-*"] }))).toHaveLength(64);
  });
});
