import type { CustodyPublicOutcome, CustodyRefusal } from "./credential-custody-contracts.js";

// One canonical module instance. No symbols, property inspection or cause walking.
const refusals = new WeakSet<object>();
const apply = Reflect.apply;
const add = WeakSet.prototype.add;
const has = WeakSet.prototype.has;
const outcome: CustodyPublicOutcome = Object.freeze({
  kind: "security-refusal",
  code: "OMEGA_CREDENTIAL_CUSTODY_REFUSED",
  message: "Credential custody refused this request.",
  retryable: false
});

/** Internal issuance only: never accepts or brands an arbitrary existing error. */
export function createCustodyRefusal(): CustodyRefusal {
  const error = new Error("Credential custody refused this request.");
  Object.defineProperties(error, {
    name: fixedField("CredentialCustodyRefusal"),
    code: fixedField("OMEGA_CREDENTIAL_CUSTODY_REFUSED"),
    replaySafe: fixedField(false)
  });
  Object.freeze(error);
  apply(add, refusals, [error]);
  return error as unknown as CustodyRefusal;
}

/** Membership only: even a revoked Proxy is safe to classify. */
export function isCustodyRefusal(error: unknown): error is CustodyRefusal {
  return typeof error === "object" && error !== null && apply(has, refusals, [error]) === true;
}

/** Value-free display record; it is deliberately not a runtime refusal. */
export function custodyRefusalPublicOutcome(error: unknown): CustodyPublicOutcome | undefined {
  return isCustodyRefusal(error) ? outcome : undefined;
}

/** FREEZE-K1K2-r3: a null-prototype descriptor with the same attributes as before (enumerable, not writable,
 * not configurable), so a polluted Object.prototype get/set/value/writable/configurable can neither change nor
 * break issuance. */
function fixedField(value: unknown): PropertyDescriptor {
  const descriptor = Object.create(null) as PropertyDescriptor;
  descriptor.value = value;
  descriptor.enumerable = true;
  descriptor.writable = false;
  descriptor.configurable = false;
  return descriptor;
}
