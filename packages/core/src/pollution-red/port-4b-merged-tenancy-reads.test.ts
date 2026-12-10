/**
 * Port round 4b, the no-proto-reads regeneration: R1-core-runtime's context repair policies came
 * into a run-identity gate file (contexts.ts) with plain reads of a policy's binding, the binding's user, a capture's org
 * and user and a run's org and user. The port reads them as own fields; each case here is red at the port head before
 * that change. Each runs its control on a clean prototype first; the polluted run must equal it.
 *
 * - A user-bound policy never admits a run that names no user of its own, whatever `Object.prototype.userId` says.
 * - A stored policy with no binding of its own stays quarantined and admits nothing, whatever `Object.prototype.binding` says.
 * - A binding made from a capture with no org or user names neither, whatever `Object.prototype` holds.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import {
  bindContextRepairPolicy,
  contextRepairPolicyAdmitsRun,
  contextRepairPolicyQuarantineReason,
  type ContextRepairPolicyRecord,
  type ContextVersionRecord
} from "../contexts.js";

const CONTROL = "control, clean prototype";
const AT = "2026-10-24T00:00:00.000Z";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

const userBound = { id: "policy-user", binding: { orgId: "org-1", userId: "victim", contextRecordId: "ctx-1", boundAt: AT } } as unknown as ContextRepairPolicyRecord;
const unbound = { id: "policy-unbound" } as unknown as ContextRepairPolicyRecord;
const inheritedBinding = { orgId: null, contextRecordId: "ctx-1", boundAt: AT };
const capture = { id: "ctx-1", capturedAt: AT } as unknown as ContextVersionRecord;

describe("port 4b: context repair policy tenancy reads never take a field from Object.prototype", () => {
  for (const mode of MODES) {
    it(`${mode.name} a user-bound policy admits no run without its own user`, async () => {
      const run = (): boolean => contextRepairPolicyAdmitsRun(userBound, { orgId: "org-1" });
      expect(run(), CONTROL).toBe(false);
      expect(await withPollution(mode.options({ userId: "victim" }), async () => run())).toBe(false);
    });

    it(`${mode.name} a policy with no binding of its own stays quarantined and admits nothing`, async () => {
      const run = (): unknown => [contextRepairPolicyQuarantineReason(unbound), contextRepairPolicyAdmitsRun(unbound, {})];
      expect(run(), CONTROL).toEqual(["unbound", false]);
      expect(await withPollution(mode.options({ binding: inheritedBinding }), async () => run())).toEqual(run());
    });

    it(`${mode.name} a capture with no org or user binds neither`, async () => {
      const run = (): unknown => JSON.parse(JSON.stringify(bindContextRepairPolicy(capture)));
      expect(run(), CONTROL).toEqual({ orgId: null, contextRecordId: "ctx-1", boundAt: AT });
      expect(await withPollution(mode.options({ orgId: "org-victim", userId: "victim" }), async () => run())).toEqual(run());
    });
  }
});
