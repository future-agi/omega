// The account a caller's kept notes and choices belong to is named by the caller's id when info gives one, since two users may share a
// display name; a caller without an id is still named by its name. Deterministic checks of accountOf; not browser evidence.
import { describe, expect, it } from "vitest";
import type { StudioInfo } from "@omega/studio-protocol/client";
import { accountOf } from "./account.js";

const info = (caller: unknown): StudioInfo => ({ protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve" }, caller } as unknown as StudioInfo);

describe("the account of a caller", () => {
  it("differs for two users who share a display name but not an id", () => {
    const one = accountOf("http://studio.test", info({ name: "Ada", kind: "user", id: "user-1" }));
    const two = accountOf("http://studio.test", info({ name: "Ada", kind: "user", id: "user-2" }));
    expect(one).not.toBe(two);
    expect(one).toBe("http://studio.test|user:user-1");
  });

  it("uses the name when the caller has no id", () => {
    expect(accountOf("http://studio.test", info({ name: "Ada", kind: "user" }))).toBe("http://studio.test|user:Ada");
    expect(accountOf("http://studio.test", info({ name: "Ada", kind: "user", id: "" }))).toBe("http://studio.test|user:Ada");
  });

  it("stays anonymous when info names no caller", () => {
    expect(accountOf("http://studio.test", info(undefined))).toBe("http://studio.test|anonymous");
    expect(accountOf("http://studio.test", info(null))).toBe("http://studio.test|anonymous");
    expect(accountOf("http://studio.test", undefined)).toBe("http://studio.test|anonymous");
  });
});
