import { describe, expect, it } from "vitest";
import type { Message } from "@omega/core";
import {
  workflowOrganismEnvironmentSnapshot,
  workflowOrganismPlanningSnapshot,
  workflowOrganismStatusAuditSnapshot,
} from "./workflow-organism-environment.js";

function tool(name: string): { readonly name: string } {
  return { name };
}

describe("workflow organism environment snapshot", () => {
  it("summarizes only capabilities visible in the current tool set", () => {
    const snapshot = workflowOrganismEnvironmentSnapshot([
      tool("organism_status"),
      tool("harness_status"),
      tool("run_task_tree"),
      tool("workflow_status"),
      tool("drive_task_tree"),
      tool("start_background_task"),
      tool("request_background_merge"),
      tool("run_task_tree_direct"),
      tool("run_task_tree_elastic"),
      tool("society_status"),
      tool("remember"),
      tool("recall"),
      tool("web_search"),
      tool("web_fetch"),
      tool("file_search"),
      tool("tool_search"),
      tool("tooling_status"),
      tool("browser_open"),
      tool("browser_click"),
      tool("line_push_text_message"),
      tool("notion_search"),
      tool("github-mcp_search_repos"),
      tool("web_fetch_fetch_url"),
      tool("framework_status"),
      tool("forge_tool"),
      tool("improve_tool"),
      tool("memory_status"),
      tool("realtime_status"),
      tool("schedule_task"),
      tool("safety_status"),
      tool("component_status"),
    ]);

    expect(snapshot).toContain("Available Omega capability stack");
    expect(snapshot).toContain("organism control plane");
    expect(snapshot).toContain("organism_status");
    expect(snapshot).toContain("Harness OS proof spine");
    expect(snapshot).toContain("harness_status");
    expect(snapshot).toContain("task-tree orchestration");
    expect(snapshot).toContain("workflow_status");
    expect(snapshot).toContain("background lanes");
    expect(snapshot).toContain("society/direct synthesis");
    expect(snapshot).toContain("direct coordinator");
    expect(snapshot).toContain("run_task_tree_direct");
    expect(snapshot).toContain("society_status");
    expect(snapshot).toContain("memory");
    expect(snapshot).toContain("memory_status");
    expect(snapshot).toContain("external research");
    expect(snapshot).toContain("workspace evidence");
    expect(snapshot).toContain("tool discovery and MCP/platform");
    expect(snapshot).toContain("tooling_status");
    expect(snapshot).toContain("browser driver");
    expect(snapshot).toContain("browser_open");
    expect(snapshot).toContain("connector app tools");
    expect(snapshot).toContain("github (github-mcp_search_repos)");
    expect(snapshot).toContain("notion (notion_search)");
    expect(snapshot).toContain("fetch (web_fetch_fetch_url)");
    expect(snapshot).toContain("line (line_push_text_message)");
    expect(snapshot).toContain("component/release audit");
    expect(snapshot).toContain("framework/tool-forge organs");
    expect(snapshot).toContain("framework_status");
    expect(snapshot).toContain("realtime/session continuity");
    expect(snapshot).toContain("scheduling and safety");
    expect(snapshot).toContain("component_status");
    expect(snapshot).toContain("safety_status");
    expect(snapshot).toContain(
      "task-tree core inventory ready no; core run_task_tree, drive_task_tree; missing inspect_task_tree; entrypoints run_task_tree, drive_task_tree",
    );
    expect(snapshot).toContain(
      "full-stack status organ inventory present memory_status, tooling_status, society_status, workflow_status, harness_status, framework_status, component_status, realtime_status, safety_status; missing none",
    );
    expect(snapshot).toContain(
      "three-lane distribution inventory background yes; society yes; direct yes; fixed society no; elastic society yes; tools start_background_task, request_background_merge, run_task_tree_direct, run_task_tree_elastic",
    );
    expect(snapshot).toContain("total tools visible to planner: 31");
  });

  it("classifies standalone direct coordinator execution as society/direct synthesis capability", () => {
    const snapshot = workflowOrganismEnvironmentSnapshot([
      tool("run_task_tree_direct"),
    ]);

    expect(snapshot).toContain("society/direct synthesis");
    expect(snapshot).toContain("direct coordinator");
    expect(snapshot).toContain("run_task_tree_direct");
    expect(snapshot).toContain("task-tree core inventory ready no; core none; missing run_task_tree, drive_task_tree, inspect_task_tree; entrypoints none");
    expect(snapshot).toContain("three-lane distribution inventory background no; society no; direct yes");
  });

  it("does not treat built-in browser-driver tools as connector MCP tools", () => {
    const snapshot = workflowOrganismEnvironmentSnapshot([
      tool("browser_open"),
      tool("browser_click"),
      tool("browser_snapshot"),
    ]);

    expect(snapshot).toContain("browser driver");
    expect(snapshot).not.toContain("connector app tools");
    expect(snapshot).not.toContain("playwright");
  });

  it("omits the snapshot when no tools are visible", () => {
    expect(workflowOrganismEnvironmentSnapshot([])).toBeUndefined();
    expect(workflowOrganismEnvironmentSnapshot(undefined)).toBeUndefined();
  });

  it("summarizes the latest organism_status preflight audit for planning", () => {
    const messages: Message[] = [
      {
        role: "tool",
        name: "organism_status",
        toolCallId: "organism-status-1",
        content: JSON.stringify({
          ok: true,
          organism: {
            fullCapabilityVisible: false,
            taskTreeCoreReady: true,
            statusOrgansReady: false,
            threeLaneToolsReady: true,
            missingStatusOrgans: ["realtime_status", "safety_status"],
            missingCoreTools: [],
          },
          connectors: {
            total: 18,
            configured: 2,
            missingIds: ["whatsapp", "telegram"],
            messaging: {
              total: 8,
              configured: 1,
            },
          },
          capabilities: {
            browser: {
              available: false,
              missingTools: ["browser_click"],
            },
          },
        }),
      },
    ];

    const snapshot = workflowOrganismStatusAuditSnapshot(messages);

    expect(snapshot).toContain("Latest organism_status preflight audit");
    expect(snapshot).toContain("full capability visible: no");
    expect(snapshot).toContain("task-tree core ready: yes");
    expect(snapshot).toContain("status organs ready: no; missing: realtime_status, safety_status");
    expect(snapshot).toContain("three-lane tools ready: yes");
    expect(snapshot).toContain("browser driver ready: no; missing: browser_click");
    expect(snapshot).toContain("connector catalog configured: 2/18; messaging: 1/8; missing: whatsapp, telegram");
    expect(snapshot).toContain("Treat missing or false audit fields as planning constraints");
  });

  it("summarizes connector catalog evidence from capabilities fallback", () => {
    const messages: Message[] = [
      {
        role: "tool",
        name: "organism_status",
        toolCallId: "organism-status-1",
        content: JSON.stringify({
          ok: true,
          organism: {
            fullCapabilityVisible: true,
            taskTreeCoreReady: true,
            statusOrgansReady: true,
            threeLaneToolsReady: true,
          },
          capabilities: {
            connectors: {
              total: 18,
              configured: 3,
              missingIds: [],
              messaging: {
                total: 8,
                configured: 2,
              },
            },
          },
        }),
      },
    ];

    const snapshot = workflowOrganismStatusAuditSnapshot(messages);

    expect(snapshot).toContain("connector catalog configured: 3/18; messaging: 2/8.");
  });

  it("threads latest workflow organism evidence into planning preflight snapshots", () => {
    const messages: Message[] = [
      {
        role: "tool",
        name: "organism_status",
        toolCallId: "organism-status-1",
        content: JSON.stringify({
          ok: true,
          organism: {
            fullCapabilityVisible: true,
            taskTreeCoreReady: true,
            statusOrgansReady: true,
            threeLaneToolsReady: true,
          },
          evidence: {
            organismEvidence: {
              available: true,
              summary: "lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1",
              connectorAppEvidence: true,
              connectorAppNodeCount: 1,
              fullOrganismEvidence: true,
            },
          },
        }),
      },
    ];

    const snapshot = workflowOrganismStatusAuditSnapshot(messages);

    expect(snapshot).toContain(
      "latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes",
    );
  });

  it("formats structured workflow organism evidence when summary text is absent", () => {
    const messages: Message[] = [
      {
        role: "tool",
        name: "organism_status",
        toolCallId: "organism-status-1",
        content: JSON.stringify({
          ok: true,
          organism: {
            fullCapabilityVisible: true,
            taskTreeCoreReady: true,
            statusOrgansReady: true,
            threeLaneToolsReady: true,
          },
          evidence: {
            organismEvidence: {
              available: true,
              lanes: "partial",
              organs: "full",
              controlPlane: true,
              societyEvidence: false,
              connectorAppEvidence: true,
              connectorApps: ["gmail", "slack"],
              fullOrganismEvidence: false,
            },
          },
        }),
      },
    ];

    const snapshot = workflowOrganismStatusAuditSnapshot(messages);

    expect(snapshot).toContain(
      "latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence no; connector apps gmail,slack; full organism evidence no",
    );
  });

  it("combines capability inventory and preflight audit into one planning snapshot", () => {
    const snapshot = workflowOrganismPlanningSnapshot({
      tools: [tool("organism_status"), tool("run_task_tree"), tool("workflow_status")],
      messages: [{
        role: "tool",
        name: "organism_status",
        toolCallId: "organism-status-1",
        content: JSON.stringify({
          organism: {
            fullCapabilityVisible: true,
            taskTreeCoreReady: true,
            statusOrgansReady: true,
            threeLaneToolsReady: true,
          },
        }),
      }],
    });

    expect(snapshot).toContain("Available Omega capability stack");
    expect(snapshot).toContain("organism control plane");
    expect(snapshot).toContain("Latest organism_status preflight audit");
    expect(snapshot).toContain("full capability visible: yes");
  });
});
