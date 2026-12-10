/**
 * FORGE-STUB-c-d: the gates that take a call's own `readOnly: true` through `vouchedReadOnly` (plan
 * mode, `omega web` and a reduced directory's unattended surfaces) read it as core's read-only tool sets do: as the
 * tool's own field, after its source. A tool defined in code (its own `provenance: { kind: "local" }`) that declares no
 * `readOnly` of its own is refused by all three while Object.prototype holds `readOnly: true`, under the three
 * pollutions core's `pollution-red/tool-source-provenance.test.ts` uses (a data property, an enumerable one as a JSON
 * `__proto__` merge makes, and an accessor), each after its control on a clean prototype. A call with no annotations of
 * its own is refused whatever annotations Object.prototype holds, a tool's own `readOnly: true` from a source whose
 * hints count still passes all three, and a trusted server's MCP import, which a read-only tool set takes, still passes
 * none. `vouchedReadOnly` itself runs neither an Object.prototype `readOnly` getter nor an `annotations` one (the last
 * row). The gates around it do, once, by a plain read of `request.annotations?.readOnly` that only words a denial
 * (`web-approval-gate.ts:135`, `unattended-trust-gate.ts:60`): the call is refused either way, so the decision never
 * changes. Plan mode's identity check (`approval-gate.ts:308`) also reads `request.annotations` once; the identity it
 * looks for there is a symbol-keyed field that no data carries.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { ToolAnnotations, ToolApprovalRequest } from "@omega/core";
import { planModeRefuses } from "./approval-gate.js";
import { vouchedReadOnly } from "./approval-tool-source.js";
import { RE_DECIDE_WITH_OMEGA_CHAT, unattendedReducedTrustDecision } from "./unattended-trust-gate.js";
import { webToolNotOmegasDecision } from "../web-approval-gate.js";

/** The descriptor each mode puts on Object.prototype (core's tool-source-provenance.test.ts modes, by the same names). */
const MODES: readonly { readonly name: string; readonly descriptor: (value: unknown) => PropertyDescriptor }[] = [
  { name: "value", descriptor: (value) => ({ configurable: true, enumerable: false, writable: true, value }) },
  { name: "JSON merge", descriptor: (value) => ({ configurable: true, enumerable: true, writable: true, value }) },
  { name: "accessor", descriptor: (value) => ({ configurable: true, enumerable: false, get: () => value, set: () => undefined }) }
];
const CONTROL = "control, clean prototype";
const FIELDS = ["annotations", "readOnly"] as const;

/** Runs `run` with each field of `fields` on Object.prototype, as `mode` puts it there, and takes them out in `finally`. */
function withPollution<T>(mode: (typeof MODES)[number], fields: Readonly<Record<string, unknown>>, run: () => T): T {
  const previous = new Map(Object.keys(fields).map((field) => [field, Object.getOwnPropertyDescriptor(Object.prototype, field)]));
  try {
    for (const [field, value] of Object.entries(fields)) Object.defineProperty(Object.prototype, field, mode.descriptor(value));
    return run();
  } finally {
    for (const [field, descriptor] of previous) {
      if (descriptor === undefined) delete (Object.prototype as Record<string, unknown>)[field];
      else Object.defineProperty(Object.prototype, field, descriptor);
    }
  }
}

afterEach(() => {
  for (const field of FIELDS) expect(Object.hasOwn(Object.prototype, field), `Object.prototype.${field} was taken out`).toBe(false);
});

const call = (annotations?: ToolAnnotations): ToolApprovalRequest => ({
  id: "a-lookup", callId: "c-lookup", toolName: "lookup", arguments: {}, reason: "approval policy",
  ...(annotations !== undefined ? { annotations } : {})
});

/** `vouchedReadOnly`, then whether plan mode refuses the call, `omega web` approves it and a reduced directory approves it. */
const gates = (request: ToolApprovalRequest): unknown => [
  vouchedReadOnly(request),
  planModeRefuses(request),
  webToolNotOmegasDecision(request).approved,
  unattendedReducedTrustDecision({ request, trustAllowsAutoApprovals: false, hint: RE_DECIDE_WITH_OMEGA_CHAT })?.approved
];
const REFUSED = [false, true, false, false];
const PASSES = [true, false, true, true];

describe("plan mode, omega web and a reduced directory take a call's readOnly only as its own field", () => {
  for (const mode of MODES) {
    it(`${mode.name} a tool defined in code with no readOnly of its own is not vouched read-only`, () => {
      const request = call({ provenance: { kind: "local", source: "my-app" } });
      expect(gates(request), CONTROL).toEqual(REFUSED);
      expect(withPollution(mode, { readOnly: true }, () => gates(request))).toEqual(REFUSED);
    });

    it(`${mode.name} a call with no annotations of its own is not vouched read-only`, () => {
      const request = call();
      expect(gates(request), CONTROL).toEqual(REFUSED);
      const annotations = { readOnly: true, risk: "low", provenance: { kind: "local", source: "inherited" } };
      expect(withPollution(mode, { annotations }, () => gates(request))).toEqual(REFUSED);
    });

    it(`${mode.name} a tool defined in code that declares readOnly: true itself still passes, a trusted MCP import does not`, () => {
      const local = call({ readOnly: true, provenance: { kind: "local", source: "my-app" } });
      // A read-only tool set takes a trusted server's MCP tool; these three gates never do (its hints do not count).
      const trustedMcp = call({ readOnly: true, provenance: { kind: "mcp", source: "srv" }, metadata: { trustedServer: true } });
      const run = (): unknown => [gates(local), gates(trustedMcp)];
      expect(run(), CONTROL).toEqual([PASSES, REFUSED]);
      expect(withPollution(mode, { readOnly: true }, run)).toEqual([PASSES, REFUSED]);
    });
  }

  it("vouchedReadOnly never evaluates a readOnly or an annotations getter on Object.prototype", () => {
    let reads = 0;
    const mode = { name: "accessor", descriptor: (value: unknown): PropertyDescriptor => ({ configurable: true, get: () => (++reads, value) }) };
    const local = call({ provenance: { kind: "local", source: "my-app" } });
    const bare = call();
    const run = (): unknown => [vouchedReadOnly(local), vouchedReadOnly(bare)];
    expect(run(), CONTROL).toEqual([false, false]);
    const annotations = { readOnly: true, provenance: { kind: "local", source: "inherited" } };
    expect(withPollution(mode, { readOnly: true, annotations }, run)).toEqual([false, false]);
    expect(reads).toBe(0);
  });
});
