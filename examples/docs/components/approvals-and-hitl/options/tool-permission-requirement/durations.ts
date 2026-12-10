// ToolPermissionRequirement.duration: which later calls one approved request covers. Each duration
// is approved once, on call 1 of run 1 in session 1, then asked about four later calls.
import {
  InMemoryPermissionStore,
  PermissionController,
  tool,
  type AgentSpec,
  type RuntimeContext,
  type ToolPermissionDuration
} from "@omega/core";

export function exportTool(duration: ToolPermissionDuration) {
  return tool({
    name: "export_report",
    description: "Export the monthly report to the shared drive.",
    inputSchema: { month: "string" },
    annotations: {
      approval: { mode: "always" },
      permissions: [
        {
          id: "drive.write",
          label: "Write to the shared drive",
          surface: "filesystem",
          grants: ["write"],
          scope: "workspace",
          reason: "Puts files where the whole team can read them.",
          risk: "medium",
          duration // (1)
        }
      ]
    },
    execute: ({ month }: { month: string }) => ({ exported: month })
  });
}

const agent = { id: "reporter" } as AgentSpec;
const context = (runId: string, sessionId: string): RuntimeContext =>
  ({ runId, traceId: runId, sessionId, agent });

/** Whether an approval of run 1's call 1 covers each later call. */
export async function coverage(duration: ToolPermissionDuration) {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const report = exportTool(duration);
  const ask = (runId: string, sessionId: string, callId: string) =>
    controller.resolveToolApproval(
      {
        id: `approval-${callId}`,
        toolName: report.name,
        callId,
        arguments: { month: "May" },
        reason: "Exports need a reviewer.",
        annotations: report.annotations!
      },
      context(runId, sessionId)
    );

  const first = await ask("run-1", "session-1", "call-1");
  await controller.approve(String(first.metadata!.permissionRequestId));
  return {
    sameCall: (await ask("run-1", "session-1", "call-1")).approved,
    sameRun: (await ask("run-1", "session-1", "call-2")).approved,
    sameSession: (await ask("run-2", "session-1", "call-3")).approved,
    otherSession: (await ask("run-3", "session-2", "call-4")).approved
  };
}

export async function main(): Promise<string[]> {
  const lines = ["duration        same call  same run  same session  other session"];
  for (const duration of ["per-call", "workflow", "session", "until-revoked"] as const) {
    const covered = await coverage(duration);
    const cell = (value: boolean, width: number) => (value ? "covered" : "asks").padEnd(width);
    lines.push(
      `${duration.padEnd(16)}${cell(covered.sameCall, 11)}${cell(covered.sameRun, 10)}` +
        `${cell(covered.sameSession, 14)}${cell(covered.otherSession, 0)}`.trimEnd()
    );
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
