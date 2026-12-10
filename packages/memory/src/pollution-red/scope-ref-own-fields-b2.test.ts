/**
 * P-POLL B2 close-out verify repair (H3): `createMemoryScopeRef` reads the input's protocol, id, scope and metadata as
 * the input holds them, as it already read the nine tenancy ids (B2.3, PP-04). Before, it read those four through the
 * prototype chain, so an `id` on `Object.prototype` gave a ref the input never named: its events counted in that
 * other scope (docs/public-docs/memory/erasure-and-retention.md, "A scope ref built while the prototype is polluted").
 *
 * Each case builds the ref on a clean prototype first (the control, pinned), then with one field defined on
 * `Object.prototype` (as a JSON `__proto__` merge writes it, enumerable), and expects the clean answer. At 731c11cef
 * (the close-out head) every polluted half took the inherited value. The process does not call hardenIntrinsics()
 * (P-POLL B2 spec R57-2).
 */
import { afterEach, describe, expect, it } from "vitest";
import { createMemoryScopeRef } from "../contracts.js";

const CONTROL = "control, a clean Object.prototype";
const polluted: string[] = [];
function pollute(key: string, value: unknown): void {
  polluted.push(key);
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: true });
}
afterEach(() => {
  for (const key of polluted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});
const built = (input: object): unknown => {
  try {
    return { ...createMemoryScopeRef(input as never) };
  } catch (error) {
    return (error as Error).message;
  }
};

describe("createMemoryScopeRef reads only the input's own protocol, id, scope and metadata", () => {
  it("an inherited id never names the ref: an input without one is refused as without one", () => {
    const input = { scope: "user", orgId: "acme" };
    expect(built(input), CONTROL).toBe("id is required.");
    pollute("id", "victim-scope");
    expect(built(input)).toBe("id is required.");
  });

  it("an inherited scope, protocol or metadata never joins the ref", () => {
    const input = { id: "mine", orgId: "acme" };
    const clean = built(input);
    expect(clean, CONTROL).toEqual({ protocol: "omega-memory-scope-ref/v0", id: "mine", orgId: "acme" });
    pollute("scope", "org");
    pollute("protocol", "victim-protocol/v9");
    pollute("metadata", { injected: true });
    expect(built(input)).toEqual(clean);
  });

  it("the input's own fields still win, and a class or base object's fields are the input's", () => {
    pollute("id", "victim-scope");
    pollute("scope", "org");
    expect(built({ id: "mine", scope: "user", orgId: "acme" })).toEqual({ protocol: "omega-memory-scope-ref/v0", id: "mine", scope: "user", orgId: "acme" });
    expect(built(Object.create({ id: "base", scope: "agent" }) as object)).toEqual({ protocol: "omega-memory-scope-ref/v0", id: "base", scope: "agent" });
  });
});
