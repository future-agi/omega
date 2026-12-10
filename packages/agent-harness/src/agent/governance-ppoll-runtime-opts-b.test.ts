/**
 * PPOLL-RUNTIME-OPTS-b: the agent harness's copy of the runtime's approver. buildGovernance
 * takes the caller's own `approveTool` (governance.ts `harnessApprover`: the options' own property or one their own class
 * or base object holds, from its property descriptor), so one only Object.prototype holds never replaces the profile's
 * posture.
 *
 * At d68309a377 (PPOLL-RUNTIME-OPTS) `options.approveTool ?? posture` took Object.prototype's value: a function there
 * approved every risk-gated call of a `deny-high` profile, and a JSON-merged `true` became the approver itself.
 * Controls: an injected approver, plain or class-held, is used as before.
 */
import type { ToolApprovalHandler } from "@omega/core";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { buildGovernance, type BuildGovernanceOptions } from "./governance.js";
import type { GovernanceConfig } from "./profiles.js";

const DATA_MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) }
];
const config: GovernanceConfig = { approval: "deny-high", preActionDeny: false, syscallAudit: false };
const request = { toolName: "shell_exec" } as Parameters<ToolApprovalHandler>[0];
const context = {} as Parameters<ToolApprovalHandler>[1];

/** What the harness's approver decides for a risk-gated call. */
async function decides(options: BuildGovernanceOptions): Promise<boolean | string> {
  const { approveTool } = buildGovernance(options);
  if (typeof approveTool !== "function") return `not a function: ${String(approveTool)}`;
  return (await approveTool(request, context)).approved;
}

describe("PPOLL-RUNTIME-OPTS-b (i) the agent harness's approver is the caller's own or the profile's posture", () => {
  it("control, clean prototype: a deny-high profile with no approver of its own denies the risk-gated call", async () => {
    expect(await decides({ config, profileId: "p", tools: [] })).toBe(false);
  });

  it("value: Object.prototype.approveTool (a function) does not replace a deny-high posture (at d68309a377 it approved)", async () => {
    const approvesAll: ToolApprovalHandler = () => ({ approved: true });
    expect(await withPollution(DATA_MODES[0]!.options({ approveTool: approvesAll }), () => decides({ config, profileId: "p", tools: [] }))).toBe(false);
  });

  for (const mode of DATA_MODES) {
    it(`${mode.name}: Object.prototype.approveTool = true does not become the approver (at d68309a377 it did, and was not a function)`, async () => {
      expect(await withPollution(mode.options({ approveTool: true }), () => decides({ config, profileId: "p", tools: [] }))).toBe(false);
    });

    it(`${mode.name}: the caller's own approver, plain or class-held, decides as at d68309a377`, async () => {
      await withPollution(mode.options({ approveTool: true }), async () => {
        expect(await decides({ config, profileId: "p", tools: [], approveTool: () => ({ approved: true }) })).toBe(true);
        const base = Object.create({ approveTool: () => ({ approved: true }) }) as BuildGovernanceOptions;
        expect(await decides(Object.assign(base, { config, profileId: "p", tools: [] }))).toBe(true);
      });
    });
  }
});
