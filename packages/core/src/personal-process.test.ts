import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  FilePersonalAgentProcessStore,
  InMemoryPermissionStore,
  InMemoryPersonalAgentProcessStore,
  PersonalAgentProcessController,
  PermissionController,
  latestPersonalAgentProcess,
  summarizePersonalAgentProcess,
  type AgentSpec
} from "./index.js";

const agent: AgentSpec = {
  id: "personal_operator",
  name: "Personal Operator",
  instructions: "Run continuously and ask for approval before side effects.",
  model: "futureagi-gateway",
  sandbox: {
    mode: "local",
    root: ".omega/workspaces/personal_operator"
  }
};

describe("personal agent process", () => {
  it("tracks heartbeat, sessions, channel bindings, and events for always-on agents", async () => {
    const controller = new PersonalAgentProcessController(new InMemoryPersonalAgentProcessStore());
    const processRecord = await controller.start({
      agent,
      pid: 1234,
      host: "127.0.0.1",
      port: 8787,
      serverUrl: "http://127.0.0.1:8787",
      workspaceRoot: ".omega/workspaces/personal_operator",
      capabilities: [
        {
          id: "gateway.webchat",
          label: "WebChat gateway",
          status: "ready"
        }
      ]
    });
    await controller.heartbeat(processRecord.id, { tick: 1 });
    const withSession = await controller.openSession(processRecord.id, { kind: "local", title: "Main session" });
    const sessionId = withSession.sessions[0]!.id;
    const withChannel = await controller.bindChannel(processRecord.id, {
      connectorId: "channel.webchat",
      channelId: "local-browser",
      sessionId
    });
    const withEvent = await controller.appendEvent(processRecord.id, {
      kind: "message.received",
      message: "User message received.",
      sessionId
    });
    const summary = summarizePersonalAgentProcess(withEvent);

    expect(withChannel.channelBindings[0]).toMatchObject({ connectorId: "channel.webchat", status: "bound" });
    expect(withEvent.sessions[0]).toMatchObject({ id: sessionId, status: "active" });
    expect(withEvent.events.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["process.started", "session.opened", "channel.bound", "message.received"])
    );
    expect(summary).toMatchObject({
      id: processRecord.id,
      status: "running",
      activeSessions: 1,
      channelBindings: 1
    });
  });

  it("persists process state for reconnectable local daemons", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-personal-process-"));
    const statePath = path.join(dir, "processes.json");
    try {
      const controller = new PersonalAgentProcessController(new FilePersonalAgentProcessStore(statePath));
      const record = await controller.start({ agent, serverUrl: "http://127.0.0.1:8787" });
      await controller.openSession(record.id, { kind: "channel", title: "Global Chat DM", metadata: { connectorId: "channel.global-chat" } });
      await controller.stop(record.id, "test shutdown");

      const reloaded = new PersonalAgentProcessController(new FilePersonalAgentProcessStore(statePath));
      const latest = latestPersonalAgentProcess(await reloaded.list())!;

      expect(latest.id).toBe(record.id);
      expect(latest.status).toBe("stopped");
      expect(latest.stopReason).toBe("test shutdown");
      expect(latest.sessions).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reloads file state so live processes can observe external stop requests", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-personal-process-"));
    const statePath = path.join(dir, "processes.json");
    try {
      const live = new PersonalAgentProcessController(new FilePersonalAgentProcessStore(statePath));
      const external = new PersonalAgentProcessController(new FilePersonalAgentProcessStore(statePath));
      const record = await live.start({ agent, serverUrl: "http://127.0.0.1:8787" });

      const stopping = await external.requestStop(record.id, "maintenance window");
      const afterHeartbeat = await live.heartbeat(record.id, { tick: 2 });

      expect(stopping.status).toBe("stopping");
      expect(afterHeartbeat.status).toBe("stopping");
      expect(afterHeartbeat.stopReason).toBe("maintenance window");
      expect(afterHeartbeat.events.map((event) => event.kind)).toContain("process.stop_requested");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("projects queued and resolved tool permissions into process events", async () => {
    const processStore = new InMemoryPersonalAgentProcessStore();
    const processController = new PersonalAgentProcessController(processStore);
    const permissionStore = new InMemoryPermissionStore();
    const permissionController = new PermissionController(permissionStore);
    const processRecord = await processController.start({ agent, serverUrl: "http://127.0.0.1:8787" });
    const request = await permissionController.requestFromToolApproval(
      {
        id: "approval_terminal",
        toolName: "terminal_exec",
        callId: "call_terminal",
        arguments: { command: "npm", args: ["test"] },
        reason: "Terminal command requires approval.",
        risk: "high",
        annotations: {
          risk: "high",
          permissions: [
            {
              id: "terminal.execute",
              label: "Run terminal commands",
              surface: "terminal",
              grants: ["execute"],
              scope: "sandbox",
              reason: "Execute command inside the approved sandbox.",
              risk: "high",
              duration: "per-call"
            }
          ]
        }
      },
      {
        runId: "run_permission_prompt",
        traceId: "trace_permission_prompt",
        agent,
        sessionId: "session_permission_prompt",
        userId: "user_permission_prompt"
      }
    );

    const prompted = await processController.syncPermissionPrompts(processRecord.id, {
      requests: await permissionStore.listRequests()
    });
    const promptedAgain = await processController.syncPermissionPrompts(processRecord.id, {
      requests: await permissionStore.listRequests()
    });
    await permissionController.approve(request.id, { reviewerId: "operator", reason: "Run tests." });
    const resolved = await processController.syncPermissionPrompts(processRecord.id, {
      requests: await permissionStore.listRequests(),
      grants: await permissionStore.listGrants()
    });

    expect(prompted.events.filter((event) => event.kind === "permission.prompt")).toHaveLength(1);
    expect(prompted.events.find((event) => event.kind === "permission.prompt")).toMatchObject({
      severity: "warn",
      sessionId: "session_permission_prompt",
      metadata: {
        permissionRequestId: request.id,
        toolName: "terminal_exec",
        permissions: ["terminal.execute"],
        argumentKeys: ["command", "args"]
      }
    });
    expect(promptedAgain.events.filter((event) => event.kind === "permission.prompt")).toHaveLength(1);
    expect(resolved.events.filter((event) => event.kind === "permission.resolved")).toHaveLength(1);
    expect(resolved.events.find((event) => event.kind === "permission.resolved")).toMatchObject({
      severity: "info",
      metadata: {
        permissionRequestId: request.id,
        status: "approved",
        reviewerId: "operator"
      }
    });
  });
});
