import { describe, expect, it } from "vitest";
import {
  approvalFromLocalGate,
  APPROVAL_DENY_TIER_FACTORS,
  approvalEnterDefault,
  approvalEnterDefaultReason,
  isDenyTierFactor,
  type ApprovalTierInput
} from "./approval-default-tier.js";
import { approvalOpeningIndex, approvalOptionsForRequest } from "./approval-keys.js";
import type { TuiApprovalRequest } from "../types.js";

/** Drop one key from a tier input (exactOptionalPropertyTypes forbids `key: undefined`). */
function without<K extends keyof ApprovalTierInput>(input: ApprovalTierInput, key: K): ApprovalTierInput {
  const { [key]: _dropped, ...rest } = input;
  return rest as ApprovalTierInput;
}

/** The edit card the gate raises for `edit_file` / `file_write` (approval-gate.ts), inside the workspace. */
const EDIT_INSIDE: ApprovalTierInput = {
  risk: "high",
  factor: "file_edit",
  kind: "file_edit",
  allowedDecisions: ["deny", "once"],
  workspaceContained: true,
  fromLocalGate: true
};

/** A card the live controller's own gate raised (the only source a `once` row trusts). */
const LOCAL = { fromLocalGate: true } as const;

type TierRow = readonly [string, ApprovalTierInput, "once" | "deny"];

/**
 * The tier table, row by row. Each row is the card a real gate raises (factor/risk/kind as
 * approval-gate.ts and input-workflow.ts stamp them), and the option a bare, ARMED Enter picks.
 * Every row here is stamped `fromLocalGate` (below), so a `deny` is the factor's / risk's doing,
 * never just the missing source marker.
 */
const LOCAL_ROWS: readonly TierRow[] = [
  // ── once: a file edit inside the folder that /undo takes back (and what only reads: approval-marks.test.ts) ──
  ["edit_file inside the workspace (/undo reverts it)", EDIT_INSIDE, "once"],
  ["file_write inside the workspace", without(EDIT_INSIDE, "kind"), "once"],
  // ── deny: no file edit, however low its risk ──
  ["a moderate command with no deny-tier factor", { ...LOCAL, risk: "moderate", factor: "some_moderate_rule" }, "deny"],
  ["a low-risk card with no factor", { ...LOCAL, risk: "low" }, "deny"],
  ["a low-risk command where every command asks", { ...LOCAL, risk: "low", factor: "unconfined_shell" }, "deny"],
  ["starting helpers", { ...LOCAL, risk: "moderate", factor: "orchestration", kind: "orchestration" }, "deny"],
  ["an edit that always asks (AGENTS.md)", { ...EDIT_INSIDE, yes: { always: "AGENTS.md tells Omega what to do" } }, "deny"],
  // ── deny: outside the workspace, or not known to be inside ──
  ["an edit whose target is outside the workspace", { ...EDIT_INSIDE, workspaceContained: false }, "deny"],
  ["an edit from a source that does not say where it lands", without(EDIT_INSIDE, "workspaceContained"), "deny"],
  // ── deny: not revertable ──
  ["file_delete (/undo brings back only what it could keep)", { risk: "high", factor: "file_delete" }, "deny"],
  ["a shell line that writes a file (no /undo snapshot)", { risk: "high", factor: "writes_workspace_file" }, "deny"],
  // ── deny: high / critical risk ──
  ["rm -rf (recursive_force_remove)", { risk: "high", factor: "recursive_force_remove" }, "deny"],
  ["rm under kernel confinement (always asks)", { risk: "high", factor: "confined_file_delete" }, "deny"],
  ["a critical command", { risk: "critical", factor: "fork_bomb" }, "deny"],
  ["a high-risk tool with an unknown factor", { risk: "high", factor: "some_future_rule" }, "deny"],
  ["a high-risk card with no factor", { risk: "high" }, "deny"],
  ["an orchestration step at the default high risk", { risk: "high", factor: "orchestration", kind: "orchestration" }, "deny"],
  // ── deny: destructive / egress / opaque / unresolvable / network, even when rated low or moderate ──
  ["curl (network_fetch, moderate)", { risk: "moderate", factor: "network_fetch" }, "deny"],
  ["npm install (package_install, moderate)", { risk: "moderate", factor: "package_install" }, "deny"],
  ["git reset --hard (git_destructive_local, moderate)", { risk: "moderate", factor: "git_destructive_local" }, "deny"],
  ["node -e (opaque_or_egress_shape)", { risk: "low", factor: "opaque_or_egress_shape" }, "deny"],
  ["$(…) (command_substitution_shape)", { risk: "low", factor: "command_substitution_shape" }, "deny"],
  ["an unresolvable shell construct", { risk: "low", factor: "unresolvable_shell_construct" }, "deny"],
  ["an unresolvable path shape", { risk: "moderate", factor: "unresolvable_path_shape" }, "deny"],
  ["a future unresolvable_* sibling", { risk: "low", factor: "unresolvable_new_thing" }, "deny"],
  ["find -delete (unknown_destructive_shape)", { risk: "low", factor: "unknown_destructive_shape" }, "deny"],
  ["an open-world tool", { risk: "moderate", factor: "open_world_tool" }, "deny"],
  // ── deny: a /plan step gate (risk and reversibility are the model's own plan JSON) ──
  ["an irreversible /plan step rated low", { risk: "low", factor: "irreversible_step" }, "deny"],
  ["an irreversible /plan step rated moderate", { risk: "moderate", factor: "irreversible_step" }, "deny"],
  ["a reversible /plan step rated high", { risk: "high", factor: "high_risk_step" }, "deny"],
  ["a /plan step factor the gate cannot produce today (low_risk_step)", { risk: "low", factor: "low_risk_step" }, "deny"],
  // ── deny: a destructive factor outranks the edit kind ──
  ["an edit-kind card inside the workspace whose factor is rm -rf", { ...EDIT_INSIDE, factor: "recursive_force_remove" }, "deny"],
  ["an edit-kind card inside the workspace whose factor is a confined delete", { ...EDIT_INSIDE, factor: "confined_file_delete" }, "deny"],
  ["an edit-kind card inside the workspace whose factor is a shell file write", { ...EDIT_INSIDE, factor: "writes_workspace_file" }, "deny"],
  // ── deny: the card cannot or must not default to a grant ──
  ["a card that does not offer once", { risk: "low", allowedDecisions: ["deny"] }, "deny"],
  ["an edit card that does not offer once", { ...EDIT_INSIDE, allowedDecisions: ["deny"] }, "deny"],
  ["browser sign-in takeover", { risk: "low", takeover: { kind: "browser_login_takeover" } }, "deny"]
];

/** Cards this terminal's own gate did not raise (a managed agent, a remote workspace): never `once`. */
const REMOTE_ROWS: readonly TierRow[] = [
  ["a managed agent's 'low' card (free-text risk, remote action)", { risk: "low", factor: "writes the deploy config" }, "deny"],
  ["a managed agent's 'medium' card", { risk: "medium" }, "deny"],
  ["a remote card claiming an in-workspace edit", without(EDIT_INSIDE, "fromLocalGate"), "deny"],
  ["a card that says it is NOT from the local gate", { ...EDIT_INSIDE, fromLocalGate: false }, "deny"]
];

const TABLE: readonly TierRow[] = [
  ...LOCAL_ROWS.map(([name, request, expected]): TierRow => [name, { ...LOCAL, ...request }, expected]),
  ...REMOTE_ROWS
];

describe("approvalEnterDefault — the tier table", () => {
  it.each(TABLE)("%s → %s", (_name, request, expected) => {
    expect(approvalEnterDefault(request)).toBe(expected);
    expect(approvalEnterDefaultReason(request).length).toBeGreaterThan(0);
  });

  it("every deny-tier factor keeps a LOW-risk card on deny (risk alone never opens a grant)", () => {
    for (const factor of APPROVAL_DENY_TIER_FACTORS) {
      expect(approvalEnterDefault({ ...LOCAL, risk: "low", factor }), factor).toBe("deny");
      expect(isDenyTierFactor(factor.toUpperCase()), factor).toBe(true);
    }
  });

  it("a deny-tier factor keeps an in-workspace edit card on deny, and its reason does not promise /undo", () => {
    for (const factor of APPROVAL_DENY_TIER_FACTORS) {
      const card: ApprovalTierInput = { ...EDIT_INSIDE, factor };
      expect(approvalEnterDefault(card), factor).toBe("deny");
      expect(approvalEnterDefaultReason(card), factor).not.toContain("/undo reverts it");
    }
  });

  it("without fromLocalGate no card opens on once, whatever it claims about itself", () => {
    for (const [, request] of TABLE) {
      const relayed = without(request, "fromLocalGate");
      expect(approvalEnterDefault(relayed), JSON.stringify(relayed)).toBe("deny");
    }
  });

  it("no /plan step card opens on once, whatever risk the model gave the step", () => {
    for (const risk of ["low", "moderate", "high", "critical"]) {
      for (const factor of ["irreversible_step", `${risk}_risk_step`]) {
        expect(approvalEnterDefault({ ...LOCAL, risk, factor }), `${risk}/${factor}`).toBe("deny");
      }
    }
  });

  it("apart from a page or a search that only reads, a card opens on once only for a file edit the gate placed inside the workspace, whatever the risk", () => {
    const shapes: ApprovalTierInput[] = [
      ...["npm test", "npm install", "git status"].map((command) => ({ ...LOCAL, risk: "low", command })),
      ...["low", "moderate", "high", "critical"].map((risk) => ({ ...LOCAL, risk })),
      { ...LOCAL, risk: "low", workspaceContained: true },
      { ...LOCAL, risk: "high", kind: "orchestration" },
      { ...LOCAL, risk: "high", factor: "mutating_tool" },
      { ...LOCAL, risk: "high", factor: "destructive_tool" },
      { ...LOCAL, risk: "high", factor: "file_edit" },
      { ...LOCAL, risk: "high", factor: "file_edit", workspaceContained: false }
    ];
    for (const shape of shapes) {
      expect(approvalEnterDefault(shape), JSON.stringify(shape)).toBe("deny");
    }
    expect(approvalEnterDefault({ risk: "high", factor: "file_edit", workspaceContained: true, fromLocalGate: true })).toBe("once");
    expect(approvalEnterDefault({ risk: "high", factor: "file_edit", workspaceContained: true })).toBe("deny");
  });

  it("the overlay opens on the tier's pick, and on deny when the pick is not on the menu", () => {
    const edit: TuiApprovalRequest = { id: "e", command: "edit a.ts", ...EDIT_INSIDE };
    const editOpts = approvalOptionsForRequest(edit);
    expect(editOpts[approvalOpeningIndex(editOpts, edit)]).toBe("once");

    const rm: TuiApprovalRequest = { id: "r", command: "rm -rf build", risk: "high", factor: "recursive_force_remove" };
    const rmOpts = approvalOptionsForRequest(rm);
    expect(rmOpts[approvalOpeningIndex(rmOpts, rm)]).toBe("deny");

    // A request that lists only deny (the tier would say deny anyway) and one whose menu lacks `once`.
    const denyOnly: TuiApprovalRequest = { id: "d", command: "x", risk: "low", allowedDecisions: ["deny"] };
    const denyOpts = approvalOptionsForRequest(denyOnly);
    expect(denyOpts[approvalOpeningIndex(denyOpts, denyOnly)]).toBe("deny");
  });
});

describe("approvalFromLocalGate — which cards the once rows may trust", () => {
  it("a foreground gate request (no origin) is the local gate; a background lane's (origin set) is not", () => {
    expect(approvalFromLocalGate({})).toBe(true);
    expect(approvalFromLocalGate({ origin: "background lane bg-1 · coder" })).toBe(false);
  });

  it("so a lane's in-worktree edit card opens on deny even when its gate called it workspace-contained", () => {
    const laneEdit = { risk: "moderate", kind: "file_edit", workspaceContained: true, fromLocalGate: approvalFromLocalGate({ origin: "background lane bg-1 · coder" }) } as const;
    expect(approvalEnterDefault(laneEdit as never)).toBe("deny");
    const foregroundEdit = { ...laneEdit, fromLocalGate: approvalFromLocalGate({}) };
    expect(approvalEnterDefault(foregroundEdit as never)).toBe("once");
  });
});
