import { describe, expect, it } from "vitest";
import {
  formatWorkflowOrganismPreflightAuditSummary,
  workflowOrganismPreflightAuditAction,
  workflowOrganismPreflightAuditFromSnapshot,
} from "./workflow-organism-preflight-audit.js";

describe("workflow organism preflight audit", () => {
  it("parses optional browser-driver readiness without requiring old audits to include it", () => {
    const audit = workflowOrganismPreflightAuditFromSnapshot([
      "Available Omega capability stack for this organism turn:",
      "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
      "Latest organism_status preflight audit for this organism turn:",
      "- full capability visible: yes.",
      "- task-tree core ready: yes.",
      "- status organs ready: yes.",
      "- three-lane tools ready: yes.",
      "- browser driver ready: no; missing: browser_click, browser_wait.",
      "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
    ].join("\n"));

    expect(audit).toMatchObject({
      clean: false,
      fullCapabilityVisible: "yes",
      taskTreeCoreReady: "yes",
      statusOrgansReady: "yes",
      threeLaneToolsReady: "yes",
      browserDriverReady: "no",
      missingBrowserTools: ["browser_click", "browser_wait"],
      details: ["browser driver ready: no; missing: browser_click, browser_wait"],
    });
    expect(formatWorkflowOrganismPreflightAuditSummary(audit!, { prefix: false })).toBe(
      "full capability yes; task-tree yes; status organs yes; three-lane yes; browser no; missing browser browser_click,browser_wait; clean no",
    );
  });

  it("keeps legacy snapshots browser-neutral when no browser-driver line exists", () => {
    const audit = workflowOrganismPreflightAuditFromSnapshot([
      "Latest organism_status preflight audit for this organism turn:",
      "- full capability visible: yes.",
      "- task-tree core ready: yes.",
      "- status organs ready: yes.",
      "- three-lane tools ready: yes.",
    ].join("\n"));

    expect(audit).toMatchObject({
      clean: true,
      fullCapabilityVisible: "yes",
      taskTreeCoreReady: "yes",
      statusOrgansReady: "yes",
      threeLaneToolsReady: "yes",
      details: [],
    });
    expect(audit?.browserDriverReady).toBeUndefined();
    expect(audit?.missingBrowserTools).toBeUndefined();
  });

  it("preserves organism_status nextActions as concrete preflight blockers", () => {
    const audit = workflowOrganismPreflightAuditFromSnapshot([
      "Latest organism_status preflight audit for this organism turn:",
      "- full capability visible: no.",
      "- task-tree core ready: yes.",
      "- status organs ready: no; missing: realtime_status.",
      "- three-lane tools ready: unknown.",
      "- organism_status next actions: Do not claim full Omega organism integration until these status organs are visible: realtime_status. || Task-tree core tools are incomplete; do not claim autonomous dependency distribution is ready.",
    ].join("\n"));

    expect(audit).toMatchObject({
      clean: false,
      nextActions: [
        "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
        "Task-tree core tools are incomplete; do not claim autonomous dependency distribution is ready.",
      ],
      details: expect.arrayContaining([
        "organism_status next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
      ]),
    });
    expect(workflowOrganismPreflightAuditAction(audit)).toContain(
      "Next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
    );
    expect(formatWorkflowOrganismPreflightAuditSummary(audit!, { includeNextAction: true })).toContain(
      "next action Do not claim full Omega organism integration until these status organs are visible: realtime_status. (+1)",
    );
  });
});
