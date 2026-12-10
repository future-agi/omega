import { describe, expect, it } from "vitest";
import { createCustodyRefusal, isCustodyRefusal } from "./credential-custody-refusal.js";

// FREEZE-K1K2-r3 (KI09-TI-A-08, main-approved frozen repair): refusal issuance must not consult inherited
// descriptor fields. Each case pollutes one Object.prototype descriptor field with a throwing getter only
// around issuance, restores it before asserting, and checks the canonical fixed refusal. RED at FREEZE-K1K2-r2.
function check(condition: boolean, message: string): void { expect(condition, message).toBe(true); }

describe("K1K2-R3", () => {
  for (const field of ["get", "set", "value", "writable", "enumerable", "configurable"] as const) {
    it(`K1K2-R3-${field}`, () => {
      const prior = Object.getOwnPropertyDescriptor(Object.prototype, field);
      let consulted = false;
      Object.defineProperty(Object.prototype, field, { configurable: true, get() { consulted = true; throw new Error("fixture descriptor field"); } });
      let issued: unknown;
      let error: unknown;
      try { issued = createCustodyRefusal(); } catch (caught) { error = caught; }
      finally { if (prior === undefined) delete (Object.prototype as Record<string, unknown>)[field]; else Object.defineProperty(Object.prototype, field, prior); }
      check(error === undefined, "K1K2-R3 issuance does not throw under descriptor-field pollution");
      check(consulted === false, "K1K2-R3 no inherited descriptor field is consulted");
      check(isCustodyRefusal(issued), "K1K2-R3 the issued refusal is canonical");
      const record = issued as { readonly name?: unknown; readonly code?: unknown; readonly replaySafe?: unknown };
      check(record.name === "CredentialCustodyRefusal" && record.code === "OMEGA_CREDENTIAL_CUSTODY_REFUSED" && record.replaySafe === false, "K1K2-R3 fixed fields are unchanged");
      const code = Object.getOwnPropertyDescriptor(issued as object, "code");
      check(Object.isFrozen(issued) && code?.enumerable === true && code?.writable === false && code?.configurable === false, "K1K2-R3 attributes are unchanged");
    });
  }

  it("K1K2-R3-distinct", () => {
    const first = createCustodyRefusal();
    const second = createCustodyRefusal();
    check(first !== second && isCustodyRefusal(first) && isCustodyRefusal(second) && !isCustodyRefusal(new Error("x")), "K1K2-R3 issuance stays fresh and membership-classified");
  });
});
