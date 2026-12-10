import { describe, expect, it, vi } from "vitest";
import { createCustodyRefusal, isCustodyRefusal, custodyRefusalPublicOutcome } from "./credential-custody-refusal.js";

function own(input: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(input, key);
  return d !== undefined && Object.hasOwn(d, "value") ? d.value as unknown : undefined;
}

describe("credential custody refusal", () => {
  it("REFUSAL-01", () => {
    const error = createCustodyRefusal();
    const second = createCustodyRefusal();
    expect(error !== second && isCustodyRefusal(error) && isCustodyRefusal(second), "fresh local refusal identities").toBe(true);
    expect(own(error, "name") === "CredentialCustodyRefusal" && own(error, "code") === "OMEGA_CREDENTIAL_CUSTODY_REFUSED"
      && own(error, "message") === "Credential custody refused this request." && own(error, "replaySafe") === false
      && !Object.hasOwn(error, "cause"), "fixed refusal fields without source cause").toBe(true);
    const outcome = custodyRefusalPublicOutcome(error);
    expect(outcome !== undefined && Object.isFrozen(outcome) && Object.keys(outcome).length === 4
      && own(outcome, "kind") === "security-refusal" && own(outcome, "code") === "OMEGA_CREDENTIAL_CUSTODY_REFUSED"
      && own(outcome, "message") === "Credential custody refused this request." && own(outcome, "retryable") === false,
    "exact frozen public outcome").toBe(true);
    expect(outcome === custodyRefusalPublicOutcome(second), "one fixed display projection").toBe(true);
  });
  it("REFUSAL-02", () => {
    const error = createCustodyRefusal();
    let traps = 0;
    const handler: ProxyHandler<object> = {
      get() { traps += 1; throw new Error("Unexpected trap."); },
      has() { traps += 1; throw new Error("Unexpected trap."); },
      getPrototypeOf() { traps += 1; throw new Error("Unexpected trap."); },
      getOwnPropertyDescriptor() { traps += 1; throw new Error("Unexpected trap."); },
      ownKeys() { traps += 1; throw new Error("Unexpected trap."); }
    };
    const proxy = new Proxy(error, handler);
    const revoked = Proxy.revocable(error, handler); revoked.revoke();
    const getter = Object.create(null) as object;
    for (const key of ["name", "code", "message", "replaySafe", "cause"]) {
      Object.defineProperty(getter, key, { get() { traps += 1; throw new Error("Unexpected getter."); } });
    }
    const ordinary = Object.assign(new Error("Credential custody refused this request."), {
      name: "CredentialCustodyRefusal", code: "OMEGA_CREDENTIAL_CUSTODY_REFUSED", replaySafe: false
    });
    const copied = Object.defineProperties({}, Object.getOwnPropertyDescriptors(error));
    const candidates: unknown[] = [ordinary, Object.create(error) as unknown, proxy, revoked.proxy,
      structuredClone(error), JSON.parse(JSON.stringify(error)) as unknown, copied, getter,
      { cause: error }, custodyRefusalPublicOutcome(error), null, undefined, 0, "", () => error];
    let allRejected = true;
    for (const candidate of candidates) {
      allRejected = !isCustodyRefusal(candidate) && custodyRefusalPublicOutcome(candidate) === undefined && allRejected;
    }
    expect(allRejected && traps === 0, "lookalikes rejected without traps or getters").toBe(true);
  });
  it("REFUSAL-03", () => {
    const originalApply = Reflect.apply;
    const originalAdd = WeakSet.prototype.add;
    const originalHas = WeakSet.prototype.has;
    const genuine = createCustodyRefusal();
    let stable = false;
    try {
      Reflect.apply = () => false;
      WeakSet.prototype.has = () => true;
      WeakSet.prototype.add = (function (this: WeakSet<object>, _value: object): WeakSet<object> { return this; }) as unknown as typeof originalAdd;
      const fresh = createCustodyRefusal();
      stable = isCustodyRefusal(genuine) && isCustodyRefusal(fresh) && !isCustodyRefusal({});
    } finally {
      Reflect.apply = originalApply;
      WeakSet.prototype.add = originalAdd;
      WeakSet.prototype.has = originalHas;
    }
    expect(stable, "captured intrinsics retain identity classification").toBe(true);
  });
  it("REFUSAL-04", async () => {
    const original = createCustodyRefusal();
    vi.resetModules();
    try {
      const isolated = await import("./credential-custody-refusal.js");
      const foreign = isolated.createCustodyRefusal();
      expect(!isCustodyRefusal(foreign) && !isolated.isCustodyRefusal(original)
        && isolated.isCustodyRefusal(foreign), "duplicate module registries remain isolated").toBe(true);
    } finally { vi.resetModules(); }
  });
});
