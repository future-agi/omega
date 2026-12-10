/**
 * One protocol string, two exporting modules, and only one of them is type-checked.
 *
 * `TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL` is declared in BOTH
 * `release-runtime-evidence.js` and `release-runtime-observation.ts`. They agree today. Nothing
 * makes them agree tomorrow, and the asymmetry is what makes this dangerous rather than merely
 * untidy:
 *
 *   packages/cli/tsconfig.json → allowJs: true, **checkJs: false**,
 *   include: ["src/**\/*.ts", "src/**\/*.tsx", "src/chat/tui/release-runtime-evidence.js"]
 *
 * That one `.js` — the ONLY `.js` file in all of `packages/cli/src`, 74 KB — is explicitly added to
 * the build and explicitly exempt from type checking. It is not dead: `live-controller.ts`,
 * `agent-parity-evidence.ts` and `entry.tsx` all import it. So the copy that can silently drift is
 * the copy the compiler cannot see, and a `v1` → `v2` bump on the typed side would leave the
 * untyped side validating against a version that no longer exists — at runtime, in the TUI, on a
 * release attestation path.
 *
 * This is the repo's recurring defect shape: one side of a contract moves and its sibling does not.
 * The durable fix is to give the two modules one definition (or convert the `.js`), which is a
 * larger change than a drift guard should wait for. Until then, this test is the alarm.
 */

import { describe, expect, it } from "vitest";

import { TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL as FROM_EVIDENCE_JS } from "./release-runtime-evidence.js";
import { TUI_RELEASE_EXECUTION_ATTESTATION_BINDING_PROTOCOL as FROM_OBSERVATION_TS } from "./release-runtime-observation.js";

describe("release-runtime attestation binding protocol", () => {
  it("is the same string in the typed module and the untyped one", () => {
    expect(FROM_EVIDENCE_JS).toBe(FROM_OBSERVATION_TS);
  });

  it("is pinned, so a bump on one side cannot pass unnoticed", () => {
    // Both sides are asserted against the literal, not just against each other: two modules that
    // drift TOGETHER would satisfy the equality above while breaking every receipt already written.
    expect(FROM_OBSERVATION_TS).toBe("omega-tui-release-execution-attestation-binding/v1");
    expect(FROM_EVIDENCE_JS).toBe("omega-tui-release-execution-attestation-binding/v1");
  });
});
