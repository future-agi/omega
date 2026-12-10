/**
 * Port round 4b, the no-proto-reads regeneration: F01b moved the approval gates' provenance read
 * into approval-tool-source.ts, where it read `request.annotations?.provenance?.kind` plainly. A tool
 * with no provenance of its own is `no-provenance`, so its own read-only claim never counts at a gate; an inherited
 * `provenance` of kind `local` would make that claim count. The port reads the provenance and its kind as own fields;
 * this case is red at the port head before that change. The control runs on a clean prototype first.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { approvalToolSource, toolHintsCount } from "./approval-tool-source.js";

const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

describe("a call's tool source never comes from Object.prototype (port round 4b)", () => {
  for (const mode of MODES) {
    it(`${mode.name} a tool with no provenance of its own stays no-provenance, its read-only claim uncounted`, async () => {
      const request = { toolName: "lookup", annotations: { readOnly: true, risk: "low" as const } };
      const run = (): unknown => [approvalToolSource(request), toolHintsCount(request)];
      expect(run(), CONTROL).toEqual(["no-provenance", false]);
      expect(await withPollution(mode.options({ provenance: { kind: "local", source: "inherited" } }), async () => run())).toEqual(run());
    });

    it(`${mode.name} a provenance of its own with no kind of its own is no source Omega knows`, async () => {
      const request = { toolName: "lookup", annotations: { readOnly: true, risk: "low" as const, provenance: { source: "srv" } as never } };
      const run = (): unknown => approvalToolSource(request);
      expect(run(), CONTROL).toBe("no-provenance");
      expect(await withPollution(mode.options({ kind: "openapi" }), async () => run())).toBe("no-provenance");
    });
  }
});
