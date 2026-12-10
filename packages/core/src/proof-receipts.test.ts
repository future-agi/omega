import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createOmegaEvidenceProofReceipt,
  createOmegaVisualProofReceipt,
  OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL,
  OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL,
  omegaProofReceiptSchema,
  omegaProofReceiptToJson,
  parseOmegaProofReceipt,
  parseOmegaVisualProofReceipt,
  summarizeOmegaProofReceiptStatus,
  validateOmegaProofReceipt,
  validateOmegaVisualProofReceipt
} from "./index.js";

describe("Omega proof receipts", () => {
  it("creates a portable visual proof receipt with aggregate status", () => {
    const receipt = createOmegaVisualProofReceipt({
      generatedAt: "2026-05-30T09:05:00.000Z",
      surface: "builder-command-brief",
      command: {
        package: "@omega/builder",
        script: "proof:command-brief",
        recommendedRootCommand: "pnpm proof:builder-command-brief"
      },
      screenshots: {
        desktop: ".omega/proofs/builder-command-brief/desktop-command-continuity.png"
      },
      checks: [
        {
          id: "desktop-command-continuity",
          status: "passed",
          viewport: "1440x980",
          assertions: ["saved command brief rendered", "no horizontal overflow"]
        },
        {
          id: "mobile-command-continuity",
          status: "warning",
          viewport: "390x844",
          assertions: ["saved command brief rendered"]
        }
      ],
      metrics: {
        desktop: { horizontalOverflow: false }
      }
    });

    expect(receipt).toMatchObject({
      protocol: OMEGA_BUILDER_VISUAL_PROOF_RECEIPT_PROTOCOL,
      status: "warning",
      generatedAt: "2026-05-30T09:05:00.000Z",
      surface: "builder-command-brief"
    });
    expect(omegaProofReceiptToJson(receipt).checks).toHaveLength(2);
    expect(summarizeOmegaProofReceiptStatus(receipt)).toMatchObject({
      passed: true,
      checks: 2,
      warningChecks: 1,
      summary: expect.stringContaining("surface=builder-command-brief")
    });
  });

  it("parses the Builder command-brief visual receipt shape", () => {
    const receipt = {
      protocol: "omega-builder-visual-proof/v0",
      status: "passed",
      generatedAt: "2026-05-30T09:05:00.000Z",
      surface: "builder-command-brief",
      command: {
        package: "@omega/builder",
        script: "proof:command-brief",
        recommendedRootCommand: "pnpm proof:builder-command-brief"
      },
      url: "http://127.0.0.1:5173/",
      screenshots: {
        desktopContinuity: ".omega/proofs/builder-command-brief/desktop-command-continuity.png",
        desktopDrawer: ".omega/proofs/builder-command-brief/desktop-evidence-drawer.png",
        mobileContinuity: ".omega/proofs/builder-command-brief/mobile-command-continuity.png"
      },
      checks: [
        {
          id: "desktop-command-continuity-brief",
          status: "passed",
          viewport: "1440x980",
          assertions: [
            "saved command brief rendered in Command review continuity",
            "omega-command-brief/v0 protocol label visible",
            "dispatch cell visible",
            "no page-level horizontal overflow"
          ]
        },
        {
          id: "desktop-evidence-drawer-brief",
          status: "passed",
          viewport: "1440x980",
          assertions: [
            "saved command brief rendered in Evidence Drawer",
            "no page-level horizontal overflow"
          ]
        }
      ],
      metrics: {
        desktopContinuity: {
          horizontalOverflow: false
        }
      }
    };

    expect(validateOmegaVisualProofReceipt(receipt).issues).toEqual([]);
    expect(parseOmegaVisualProofReceipt(receipt).checks.map((check) => check.id)).toEqual([
      "desktop-command-continuity-brief",
      "desktop-evidence-drawer-brief"
    ]);
    expect(summarizeOmegaProofReceiptStatus(receipt)?.passed).toBe(true);
  });

  it("creates a generic evidence proof receipt for governance artifacts", () => {
    const receipt = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-05-30T11:00:00.000Z",
      surface: "builder-route-policy",
      subject: {
        kind: "handoff_route_policy_completion",
        id: "route-policy-completion-reviewer",
        ref: "reviewer"
      },
      checks: [
        {
          id: "route-policy-envelope",
          status: "passed",
          assertions: ["route=reviewer", "afterIssues=0"]
        },
        {
          id: "route-policy-diff",
          status: "passed",
          assertions: ["completion diff retained reviewed fields"]
        }
      ],
      evidenceRefs: {
        routePolicyCompletion: ["route-policy-completion-reviewer"],
        handoffRoute: ["reviewer"]
      },
      metrics: {
        afterIssues: 0
      }
    });

    expect(receipt).toMatchObject({
      protocol: OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL,
      status: "passed",
      surface: "builder-route-policy",
      subject: {
        kind: "handoff_route_policy_completion",
        id: "route-policy-completion-reviewer"
      }
    });
    expect(validateOmegaProofReceipt(receipt).issues).toEqual([]);
    expect(parseOmegaProofReceipt(receipt).protocol).toBe(OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL);
    expect(omegaProofReceiptToJson(receipt)).toMatchObject({
      evidenceRefs: {
        routePolicyCompletion: ["route-policy-completion-reviewer"]
      }
    });
    expect(summarizeOmegaProofReceiptStatus(receipt)).toMatchObject({
      protocol: OMEGA_EVIDENCE_PROOF_RECEIPT_PROTOCOL,
      passed: true,
      checks: 2,
      summary: expect.stringContaining("subject=handoff_route_policy_completion:route-policy-completion-reviewer")
    });
  });

  // W-003: `passed` read only the declared status, so a receipt declaring "passed" over a failed check
  // satisfied `omega proof validate|summary --require-passed`.
  it("never reports passed when a check failed, whatever status the receipt declares", () => {
    const failedCheck = { id: "latency-p95", status: "failed" as const, assertions: ["p95 latency 3100 ms against a 2000 ms budget"] };
    const declaredPassed = createOmegaEvidenceProofReceipt({
      status: "passed",
      generatedAt: "2026-09-24T10:00:00.000Z",
      surface: "support-bot-release-gate",
      subject: { kind: "agent", id: "support-bot" },
      checks: [failedCheck]
    });
    // The declared status is kept as written; only `passed` accounts for the checks.
    expect(summarizeOmegaProofReceiptStatus(declaredPassed)).toMatchObject({ status: "passed", passed: false, failedChecks: 1 });

    const declaredWarning = createOmegaEvidenceProofReceipt({
      status: "warning",
      generatedAt: "2026-09-24T10:00:00.000Z",
      surface: "support-bot-release-gate",
      subject: { kind: "agent", id: "support-bot" },
      checks: [{ id: "tone", status: "warning", assertions: ["tone drifted"] }, failedCheck]
    });
    expect(summarizeOmegaProofReceiptStatus(declaredWarning)).toMatchObject({ status: "warning", passed: false, failedChecks: 1 });

    const visualDeclaredPassed = createOmegaVisualProofReceipt({
      status: "passed",
      generatedAt: "2026-09-24T10:00:00.000Z",
      surface: "builder-command-brief",
      command: { package: "@omega/builder", script: "proof:command-brief", recommendedRootCommand: "pnpm proof:builder-command-brief" },
      screenshots: {},
      checks: [{ id: "desktop", status: "failed", assertions: ["no horizontal overflow"] }]
    });
    expect(summarizeOmegaProofReceiptStatus(visualDeclaredPassed)).toMatchObject({ status: "passed", passed: false, failedChecks: 1 });

    // Warnings and skips still pass, as before.
    const warningsOnly = createOmegaEvidenceProofReceipt({
      generatedAt: "2026-09-24T10:00:00.000Z",
      surface: "support-bot-release-gate",
      subject: { kind: "agent", id: "support-bot" },
      checks: [
        { id: "tone", status: "warning", assertions: ["tone drifted"] },
        { id: "latency", status: "passed", assertions: ["p95 1450 ms"] },
        { id: "vision", status: "skipped", assertions: ["no image cases"] }
      ]
    });
    expect(summarizeOmegaProofReceiptStatus(warningsOnly)).toMatchObject({ status: "warning", passed: true, failedChecks: 0 });
  });

  it("reports structural issues for unusable proof receipts", () => {
    const validation = validateOmegaVisualProofReceipt({
      protocol: "omega-builder-visual-proof/v0",
      status: "done",
      generatedAt: "",
      surface: "builder-command-brief",
      checks: [
        {
          id: "",
          status: "failed",
          assertions: []
        }
      ],
      metrics: []
    });

    expect(validation.ok).toBe(false);
    expect(validation.issues.map((issue) => issue.path)).toEqual([
      "$.status",
      "$.generatedAt",
      "$.checks[0].id",
      "$.checks[0].assertions",
      "$.metrics"
    ]);
  });

  it("publishes a schema for proof receipt artifacts", () => {
    expect(omegaProofReceiptSchema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(omegaProofReceiptSchema.$id).toContain("proof-receipt.schema.json");
    expect((omegaProofReceiptSchema.$defs as Record<string, unknown>).VisualProofReceipt).toBeTruthy();
    expect((omegaProofReceiptSchema.$defs as Record<string, unknown>).EvidenceProofReceipt).toBeTruthy();
  });

  it("keeps the published proof receipt schema artifact in sync with the SDK export", async () => {
    const root = path.resolve(process.cwd(), "../..");
    const published = JSON.parse(await readFile(path.join(root, "schemas/proof-receipt.schema.json"), "utf8")) as unknown;

    expect(published).toEqual(omegaProofReceiptSchema);
  });
});
