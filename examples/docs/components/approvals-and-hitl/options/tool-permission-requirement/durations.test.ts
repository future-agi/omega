// What each grant duration covers, and that a tool with several permissions gets the shortest one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryPermissionStore, PermissionController, type AgentSpec, type ToolPermissionRequirement } from "@omega/core";
import { exportTool, main } from "./durations.ts";

test("the coverage table", async () => {
  assert.deepEqual(await main(), [
    "duration        same call  same run  same session  other session",
    "per-call        covered    asks      asks          asks",
    "workflow        covered    covered   asks          asks",
    "session         covered    covered   covered       asks",
    "until-revoked   covered    covered   covered       covered"
  ]);
});

test("the grant takes the shortest duration among the tool's permissions", async () => {
  const base = exportTool("until-revoked").annotations!.permissions![0]!;
  const permissions: ToolPermissionRequirement[] = [base, { ...base, id: "drive.share", duration: "session" }];
  const controller = new PermissionController(new InMemoryPermissionStore());
  const agent = { id: "reporter" } as AgentSpec;
  const denied = await controller.resolveToolApproval(
    { id: "a1", toolName: "export_report", callId: "c1", arguments: {}, reason: "", annotations: { permissions } },
    { runId: "r1", traceId: "r1", sessionId: "s1", agent }
  );
  const { grants } = await controller.approve(String(denied.metadata!.permissionRequestId));
  assert.equal(grants[0]!.duration, "session");
});
