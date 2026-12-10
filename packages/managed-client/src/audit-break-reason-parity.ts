// GATE-CMP-017: the client's documented break-reason list vs the verifier's own.
//
// This file is compiled as part of the build (it is NOT a test), so it is an enforcement point: a drift
// between the two lists below fails the build of this package. It moved here, with the client, from
// `@omega/sdk`'s `surface.ts`. The import from `@omega/core` is type-only: nothing is emitted, nothing is
// exported, and the fetch-only client stays free of a run-time dependency on core.
//
// `OMEGA_AUDIT_INTEGRITY_BREAK_REASONS` (runtime-admin.ts) is DOCUMENTATION - the reasons this build
// can name, for autocomplete and for the narrowing a caller writes. It is deliberately NOT an
// acceptance list: `OmegaAuditIntegrityBreakReason` stays open and the response validator checks the
// SHAPE of `reason`, so a reason added after this client was built still arrives as the BREAK it is
// rather than as "the response was malformed". That half is settled.
//
// What was not settled is the list itself. It was hand-copied from the verifier, with nothing tying
// the two together - so when `@omega/core` learned `length_anchor_mismatch` (GATE-CMP-001's truncation
// break), this list simply did not, and neither did the OpenAPI enum or the console parser. Three
// silent copies of one fact is what GATE-CMP-017 was made of. An OPEN type stops a stale copy from
// throwing; it does not stop the copy going stale, and a doc-comment that claims to list every reason
// while missing one is a false claim the caller has no way to check.
//
// So the verifier states its reasons once, as a value (`OMEGA_AUDIT_CHAIN_BREAK_REASONS`, from which
// `OmegaAuditLogChainBreak["reason"]` is derived), and this file pins the client's copy to it IN BOTH
// DIRECTIONS. The tuple wrappers switch OFF distributive conditional types; without them a single
// unmatched member still collapses to `true`. If core adds a reason and the client does not, or the
// client invents one core cannot emit, the slot becomes `never`, `true` is not assignable, and the
// package does not build. Same guard EE runs over the published OpenAPI list
// (`AUDIT_CHAIN_BREAK_PARITY` in managed-os-runtime-paths.ts).

import type { OMEGA_AUDIT_CHAIN_BREAK_REASONS } from "@omega/core";
import type { OMEGA_AUDIT_INTEGRITY_BREAK_REASONS } from "./runtime-admin.js";

const _AUDIT_INTEGRITY_BREAK_REASON_PARITY: readonly [
  [(typeof OMEGA_AUDIT_CHAIN_BREAK_REASONS)[number]] extends [(typeof OMEGA_AUDIT_INTEGRITY_BREAK_REASONS)[number]] ? true : never,
  [(typeof OMEGA_AUDIT_INTEGRITY_BREAK_REASONS)[number]] extends [(typeof OMEGA_AUDIT_CHAIN_BREAK_REASONS)[number]] ? true : never
] = [true, true];
void _AUDIT_INTEGRITY_BREAK_REASON_PARITY; // the guard exists to be type-checked, not read
