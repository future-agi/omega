import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  type DurableRunCheckpoint,
  type DurableRunCreate,
  type DurableRunPatch,
  type DurableRunRecord,
  type DurableRunStatus,
  type DurableRunStore
} from "@omega/core";
import {
  createRealtimeSlashCommand,
  REALTIME_CONTROL_PROTOCOL,
  type RealtimeSlashCommandInput
} from "./realtime-surface.js";
import type { ChatSessionRealtimeAttachment } from "./session-controls.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

class CountingDurableRunStore implements DurableRunStore {
  readonly inner = new InMemoryDurableRunStore();
  updates = 0;

  async create(run: DurableRunCreate): Promise<DurableRunRecord> {
    return this.inner.create(run);
  }

  async get(id: string): Promise<DurableRunRecord | undefined> {
    return this.inner.get(id);
  }

  async list(status?: DurableRunStatus): Promise<DurableRunRecord[]> {
    return this.inner.list(status);
  }

  async update(id: string, patch: DurableRunPatch): Promise<DurableRunRecord> {
    this.updates += 1;
    return this.inner.update(id, patch);
  }

  async checkpoint(id: string, checkpoint: Omit<DurableRunCheckpoint, "id" | "createdAt">): Promise<DurableRunRecord> {
    return this.inner.checkpoint(id, checkpoint);
  }
}

interface RealtimeHarness {
  readonly store: CountingDurableRunStore;
  readonly setAttachmentCalls: readonly (ChatSessionRealtimeAttachment | undefined)[];
  readonly attachment: () => ChatSessionRealtimeAttachment | undefined;
  readonly fetchCalls: () => number;
  readonly fetchUrls: () => readonly string[];
  readonly output: () => string;
  readonly run: (line: string) => Promise<void>;
  readonly cleanup: () => void;
}

const harnesses: RealtimeHarness[] = [];

afterEach(() => {
  for (const harness of harnesses) {
    harness.cleanup();
  }
  harnesses.length = 0;
});

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "realtime continuity work",
      signalCount: 3,
      signals: ["realtime", "session continuity", "notification receipt"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-realtime",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /realtime --json before claiming realtime continuity integration."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true
        }
      }
    }
  };
}

describe("realtime slash surface", () => {
  it("emits receipt-only JSON no-store guidance for realtime inspection routes without side effects", async () => {
    const h = createHarness();

    await h.run("/realtime list --json");
    await h.run("/realtime get rt-1 --json");
    await h.run("/realtime events rt-1 --json");
    await h.run("/realtime replay rt-1 --json");
    await h.run("/realtime stats rt-1 --json");
    await h.run("/realtime close rt-1 --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    const receipts = jsonLines(h.output()).map((line) => (line as {
      realtimeInspection: {
        action: string;
        protocol: string;
        status: string;
        sessionId?: string;
        store: { accessible: boolean };
        server: { source: string };
        operation: {
          chatExecutes: boolean;
          chatMode: string;
          cliMethod: string;
          topLevelCommandMayMutate: boolean;
          classification: string;
        };
        commands: { topLevel: string; chatStatus: string; chatLiveProbe: string; attach?: string };
        bridge: {
          protocol: string;
          command: string;
          sourceCommand: string;
          kind: string;
          action: string;
          sessionId?: string;
          status: string;
          topLevelCommand: string;
          topLevelCommandNotRun: boolean;
          topLevelCommandExecuted: boolean;
          topLevelCommandMayMutate: boolean;
          mode: string;
          chatExecutes: string;
          storeAccessible: boolean;
          liveProbeExecuted: boolean;
          liveNetwork: boolean;
          serverSource: string;
          mutationExecuted: boolean;
          commandExecution: boolean;
        };
        safety: {
          receiptOnly: boolean;
          noImplicitNetwork: boolean;
          liveNetwork: boolean;
          startsServer: boolean;
          opensLiveSession: boolean;
          readsSecrets: boolean;
          writes: boolean;
          modelTurn: boolean;
          topLevelCommandNotRun: boolean;
        };
      };
    }).realtimeInspection);
    expect(receipts).toHaveLength(6);
    expect(receipts.map((receipt) => receipt.action)).toEqual(["list", "get", "events", "replay", "stats", "close"]);
    expect(receipts[0]).toMatchObject({
      protocol: "omega-chat-realtime-inspection/v0",
      status: "no-store",
      store: { accessible: false },
      server: { source: "none" },
      operation: {
        chatExecutes: false,
        chatMode: "receipt-only",
        cliMethod: "GET",
        topLevelCommandMayMutate: false,
        mutationExecuted: false,
        classification: "operator-read-only-inspection"
      },
      commands: {
        topLevel: "omega realtime list --server <server> --json",
        chatStatus: "/realtime --json",
        chatLiveProbe: "/realtime --live --json"
      },
      bridge: {
        protocol: "omega-chat-realtime-inspection-bridge/v0",
        command: "/realtime <action> --json",
        sourceCommand: "/realtime list --json",
        kind: "realtime-inspection",
        action: "list",
        status: "no-store",
        topLevelCommand: "omega realtime list --server <server> --json",
        topLevelCommandNotRun: true,
        topLevelCommandExecuted: false,
        topLevelCommandMayMutate: false,
        mode: "receipt-only-realtime-inspection",
        chatExecutes: "no-network-receipt-only",
        storeAccessible: false,
        liveProbeExecuted: false,
        liveNetwork: false,
        serverSource: "none",
        mutationExecuted: false,
        commandExecution: false
      },
      safety: {
        receiptOnly: true,
        noImplicitNetwork: true,
        liveNetwork: false,
        startsServer: false,
        opensLiveSession: false,
        readsSecrets: false,
        writes: false,
        modelTurn: false,
        topLevelCommandNotRun: true
      }
    });
    expect(receipts[1]).toMatchObject({
      action: "get",
      sessionId: "rt-1",
      commands: {
        topLevel: "omega realtime get rt-1 --server <server> --json",
        chatLiveProbe: "/realtime rt-1 --live --json",
        attach: "/realtime attach rt-1 --server <server> --json"
      },
      bridge: {
        protocol: "omega-chat-realtime-inspection-bridge/v0",
        action: "get",
        sessionId: "rt-1",
        sourceCommand: "/realtime get rt-1 --json",
        topLevelCommand: "omega realtime get rt-1 --server <server> --json",
        topLevelCommandNotRun: true,
        liveProbeExecuted: false,
        commandExecution: false
      }
    });
    expect(receipts[2]!.commands.topLevel).toBe("omega realtime events rt-1 --server <server> --json");
    expect(receipts[3]!.commands.topLevel).toBe("omega realtime replay rt-1 --server <server> --json");
    expect(receipts[4]).toMatchObject({
      commands: { topLevel: "omega realtime stats rt-1 --server <server> --json" },
      bridge: {
        protocol: "omega-chat-realtime-inspection-bridge/v0",
        action: "stats",
        topLevelCommandMayMutate: true,
        mutationExecuted: false,
        commandExecution: false
      },
      operation: {
        cliMethod: "POST",
        topLevelCommandMayMutate: true,
        mutationExecuted: false,
        classification: "operator-posts-transport-stats-sample"
      }
    });
    expect(receipts[5]).toMatchObject({
      commands: { topLevel: "omega realtime close rt-1 --server <server> --json" },
      bridge: {
        protocol: "omega-chat-realtime-inspection-bridge/v0",
        action: "close",
        topLevelCommandMayMutate: true,
        mutationExecuted: false,
        commandExecution: false
      },
      operation: {
        cliMethod: "POST",
        topLevelCommandMayMutate: true,
        mutationExecuted: false,
        classification: "operator-closes-session"
      }
    });
    expect(h.output()).not.toContain("{\"realtime\":");
  });

  it("uses an attached realtime server in inspection guidance without probing", async () => {
    const h = createHarness(false, {
      attachment: {
        sessionId: "rt-attached",
        serverUrl: "http://localhost:8787",
        attachedAt: "2026-06-19T00:00:00.000Z",
        source: "operator"
      }
    });

    await h.run("/realtime get rt-attached --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    const receipt = (jsonLines(h.output())[0] as {
      realtimeInspection: {
        server: { url: string; source: string };
        commands: { topLevel: string; attach: string };
      };
    }).realtimeInspection;
    expect(receipt.server).toMatchObject({
      url: "http://localhost:8787",
      source: "attachment"
    });
    expect(receipt.commands.topLevel).toBe("omega realtime get rt-attached --server http://localhost:8787 --json");
    expect(receipt.commands.attach).toBe("/realtime attach rt-attached --server http://localhost:8787 --json");
  });

  it("persists realtime attachment metadata without validating the remote server or session", async () => {
    const h = createHarness();

    await h.run("/realtime attach rt-attached --server http://localhost:8787 --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(1);
    expect(h.setAttachmentCalls).toEqual([
      expect.objectContaining({
        sessionId: "rt-attached",
        serverUrl: "http://localhost:8787",
        source: "operator"
      })
    ]);
    expect(h.attachment()).toEqual(expect.objectContaining({
      sessionId: "rt-attached",
      serverUrl: "http://localhost:8787",
      source: "operator"
    }));
    expect(jsonLines(h.output())).toEqual([
      {
        realtime: expect.objectContaining({
          protocol: REALTIME_CONTROL_PROTOCOL,
          attached: true,
          attachmentPersisted: true,
          validation: "not-run",
          detail: "local realtime attachment saved; remote server/session was not probed or validated",
          sessionId: "rt-attached",
          serverUrl: "http://localhost:8787",
          audit: {
            protocol: "omega-chat-realtime-attachment-audit/v0",
            surface: "realtime-surface",
            action: "attach",
            scope: "chat-session",
            stateMutation: "session-realtime-attachment",
            persistedToSessionStore: true,
            remoteValidation: "not-run",
            commandExecution: false,
            topLevelCommandNotRun: true,
            backendMessaging: false,
            liveNetwork: false,
            startsServer: false,
            opensLiveSession: false,
            readsSecrets: false,
            modelTurn: false
          },
          safety: {
            localSessionStateWrite: true,
            remoteServerValidated: false,
            liveNetwork: false,
            startsServer: false,
            opensLiveSession: false,
            readsSecrets: false,
            commandExecution: false,
            modelTurn: false
          },
          next: "/realtime --live"
        })
      }
    ]);
  });

  it("clears realtime attachment metadata without contacting the remote server", async () => {
    const h = createHarness(false, {
      attachment: {
        sessionId: "rt-attached",
        serverUrl: "http://localhost:8787",
        attachedAt: "2026-06-19T00:00:00.000Z",
        source: "operator"
      }
    });

    await h.run("/realtime detach --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(1);
    expect(h.setAttachmentCalls).toEqual([undefined]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([
      {
        realtime: expect.objectContaining({
          protocol: REALTIME_CONTROL_PROTOCOL,
          attached: false,
          attachmentPersisted: true,
          validation: "not-run",
          detail: "local realtime attachment cleared; remote server/session was not probed or closed",
          previousSessionId: "rt-attached",
          audit: {
            protocol: "omega-chat-realtime-attachment-audit/v0",
            surface: "realtime-surface",
            action: "detach",
            scope: "chat-session",
            stateMutation: "session-realtime-attachment",
            persistedToSessionStore: true,
            remoteValidation: "not-run",
            commandExecution: false,
            topLevelCommandNotRun: true,
            backendMessaging: false,
            liveNetwork: false,
            startsServer: false,
            opensLiveSession: false,
            readsSecrets: false,
            modelTurn: false
          },
          safety: {
            localSessionStateWrite: true,
            remoteServerValidated: false,
            liveNetwork: false,
            startsServer: false,
            opensLiveSession: false,
            readsSecrets: false,
            commandExecution: false,
            modelTurn: false
          },
          next: "/realtime --json"
        })
      }
    ]);
  });

  it("executes explicit live realtime inspection probes without mutating server state", async () => {
    const h = createHarness(false, {
      attachment: {
        sessionId: "rt-live",
        serverUrl: "http://localhost:8787",
        attachedAt: "2026-06-19T00:00:00.000Z",
        source: "operator"
      },
      fetch: async (request) => {
        const url = String(request);
        if (url.endsWith("/realtime/sessions")) {
          return new Response(JSON.stringify({
            realtimeSessions: [
              { sessionId: "rt-live", agentId: "omega-chat", status: "active", pendingInputCount: 0 }
            ]
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({
          realtimeSession: {
            sessionId: "rt-live",
            agentId: "omega-chat",
            status: "active",
            pendingInputCount: 0,
            transportStatsTotalSamples: 2
          },
          events: [{ id: "evt-1", kind: "turn.started" }],
          replay: { turns: [{ id: "turn-1" }] },
          diagnostics: { eventCount: 1, turnCount: 1, transportStatsSampleCount: 2 }
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
    });

    await h.run("/realtime list --live --json");
    await h.run("/realtime get rt-live --live --json");
    await h.run("/realtime events rt-live --live --json");
    await h.run("/realtime replay rt-live --live --json");
    await h.run("/realtime stats rt-live --live --json");
    await h.run("/realtime close rt-live --live --json");

    expect(h.fetchCalls()).toBe(6);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.fetchUrls()).toEqual([
      "http://localhost:8787/realtime/sessions",
      "http://localhost:8787/realtime/sessions/rt-live",
      "http://localhost:8787/realtime/sessions/rt-live",
      "http://localhost:8787/realtime/sessions/rt-live",
      "http://localhost:8787/realtime/sessions/rt-live",
      "http://localhost:8787/realtime/sessions/rt-live"
    ]);
    const receipts = jsonLines(h.output()).map((line) => (line as {
      realtimeInspection: {
        status: string;
        action: string;
        live: {
          requested: boolean;
          ok: boolean;
          mode: "list" | "session";
          sessions: unknown[];
          selectedSession?: { sessionId: string };
          eventCount?: number;
          replay?: { turnCount: number };
          diagnostics?: { transportStatsSampleCount: number };
        };
        operation: {
          chatExecutes: boolean;
          chatMode: string;
          topLevelCommandMayMutate: boolean;
          mutationExecuted: boolean;
        };
        bridge: {
          protocol: string;
          action: string;
          status: string;
          mode: string;
          chatExecutes: string;
          liveProbeExecuted: boolean;
          liveNetwork: boolean;
          serverSource: string;
          topLevelCommandNotRun: boolean;
          commandExecution: boolean;
        };
        safety: { receiptOnly: boolean; noImplicitNetwork: boolean; liveNetwork: boolean; writes: boolean; startsServer: boolean };
      };
    }).realtimeInspection);
    expect(receipts).toHaveLength(6);
    expect(receipts.map((receipt) => receipt.status)).toEqual(Array(6).fill("live-probe"));
    expect(receipts.every((receipt) => receipt.operation.chatExecutes)).toBe(true);
    expect(receipts.every((receipt) => receipt.operation.chatMode === "explicit-live-probe")).toBe(true);
    expect(receipts.every((receipt) => receipt.operation.mutationExecuted === false)).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.protocol === "omega-chat-realtime-inspection-bridge/v0")).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.status === "live-probe")).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.mode === "explicit-live-probe")).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.chatExecutes === "bounded-realtime-status-read")).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.liveProbeExecuted === true && receipt.bridge.liveNetwork === true)).toBe(true);
    expect(receipts.every((receipt) => receipt.bridge.topLevelCommandNotRun === true && receipt.bridge.commandExecution === false)).toBe(true);
    expect(receipts.every((receipt) => receipt.safety.liveNetwork === true && receipt.safety.noImplicitNetwork === true)).toBe(true);
    expect(receipts.every((receipt) => receipt.safety.writes === false && receipt.safety.startsServer === false)).toBe(true);
    expect(receipts[0]).toMatchObject({
      action: "list",
      bridge: {
        action: "list",
        serverSource: "explicit"
      },
      live: {
        requested: true,
        ok: true,
        mode: "list",
        sessions: [{ sessionId: "rt-live", status: "active" }]
      }
    });
    expect(receipts[1]).toMatchObject({
      action: "get",
      live: {
        requested: true,
        ok: true,
        mode: "session",
        selectedSession: { sessionId: "rt-live" },
        eventCount: 1,
        replay: { turnCount: 1 },
        diagnostics: { transportStatsSampleCount: 2 }
      }
    });
    expect(receipts[4]!.operation.topLevelCommandMayMutate).toBe(true);
    expect(receipts[5]!.operation.topLevelCommandMayMutate).toBe(true);
  });

  it("bounds explicit live realtime inspection probes with operator timeout receipts", async () => {
    const h = createHarness(false, {
      attachment: {
        sessionId: "rt-slow",
        serverUrl: "http://localhost:8787",
        attachedAt: "2026-06-19T00:00:00.000Z",
        source: "operator"
      },
      fetch: async () => await new Promise<Response>(() => undefined)
    });

    await h.run("/realtime get rt-slow --live --timeout-ms 100 --json");

    expect(h.fetchCalls()).toBe(1);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    const receipt = (jsonLines(h.output())[0] as {
      realtimeInspection: {
        status: string;
        live: {
          requested: boolean;
          ok: boolean;
          mode: "list" | "session";
          timeoutMs: number;
          timedOut?: true;
          error?: string;
        };
        safety: { liveNetwork: boolean };
      };
    }).realtimeInspection;
    expect(receipt.status).toBe("live-probe");
    expect(receipt.live).toMatchObject({
      requested: true,
      ok: false,
      mode: "session",
      timeoutMs: 100,
      timedOut: true
    });
    expect(receipt.live.error).toContain("timed out after 100ms");
    expect(receipt.safety.liveNetwork).toBe(true);
  });

  it("bounds one-shot notification receipts with operator timeout receipts", async () => {
    const h = createHarness(false, {
      fetch: async () => await new Promise<Response>(() => undefined),
      buildHealthRef: async () => ({
        protocol: "omega-chat-health/v0",
        healthId: "health-timeout"
      })
    });

    await h.run("/realtime notifications --once --server http://localhost:8787 --timeout-ms 100 --json");

    expect(h.fetchCalls()).toBe(1);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    const receipt = (jsonLines(h.output())[0] as {
      realtime: {
        notifications: {
          receipt: {
            requested: boolean;
            ok: boolean;
            status: string;
            timeoutMs: number;
            timedOut?: true;
            error?: string;
          };
        };
        safety: { networkTimeoutMs: number };
      };
    }).realtime;
    expect(receipt.notifications.receipt).toMatchObject({
      requested: true,
      ok: false,
      status: "timed-out",
      timeoutMs: 100,
      timedOut: true
    });
    expect(receipt.notifications.receipt.error).toContain("timed out after 100ms");
    expect(receipt.safety.networkTimeoutMs).toBe(100);
  });

  it("threads latest workflow receipt into realtime status", async () => {
    const h = createHarness(false, {
      lastWorkflowReceipt: workflowReceipt(),
      buildHealthRef: async () => ({
        protocol: "omega-chat-health/v0",
        healthId: "health-realtime",
        status: "ok"
      })
    });

    await h.run("/realtime --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    const parsed = (jsonLines(h.output())[0] as {
      realtime: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: {
            available: boolean;
            summary: readonly string[];
          };
        };
      };
    }).realtime;
    expect(parsed.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /realtime --json before claiming realtime continuity integration.",
      blocker: "needs setup: next action Inspect /realtime --json before claiming realtime continuity integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /realtime --json before claiming realtime continuity integration.",
      "task-tree: expected yes; called yes; tool run_task_tree; phase drive; stop preflight-blocked"
    ]));

    const human = createHarness(false, {
      lastWorkflowReceipt: workflowReceipt(),
      buildHealthRef: async () => ({
        protocol: "omega-chat-health/v0",
        healthId: "health-realtime",
        status: "ok"
      })
    });

    await human.run("/realtime");

    expect(human.output()).toContain("workflow           : needs setup: next action Inspect /realtime --json before claiming realtime continuity integration.");
    expect(human.output()).toContain("inspect=/route last --json");
    expect(human.fetchCalls()).toBe(0);
    expect(human.store.updates).toBe(0);
  });

  it("rejects malformed inspection args before health, network, or store work", async () => {
    const h = createHarness();

    await h.run("/realtime get --json");
    await h.run("/realtime list rt-1 --json");
    await h.run("/realtime events rt-1 --bogus --json");
    await h.run("/realtime close rt-1 --reason --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime get --json",
          token: "/realtime",
          subcommand: "get",
          reason: "missing-arguments",
          args: "get --json",
          detail: "missing realtime session id",
          valid: expect.arrayContaining(["/realtime get <sessionId> [--live] [--timeout-ms <ms>] --json"])
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime list rt-1 --json",
          token: "/realtime",
          subcommand: "list",
          reason: "invalid-arguments",
          args: "list rt-1 --json",
          detail: "unexpected session id rt-1 for /realtime list"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime events rt-1 --bogus --json",
          token: "/realtime",
          subcommand: "events",
          reason: "invalid-arguments",
          args: "events rt-1 --bogus --json",
          detail: "unknown option --bogus",
          flag: "--bogus"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime close rt-1 --reason --json",
          token: "/realtime",
          subcommand: "close",
          reason: "missing-arguments",
          args: "close rt-1 --reason --json",
          detail: "missing value for --reason",
          flag: "--reason"
        })
      }
    ]);
    expect(h.output()).not.toContain("{\"realtimeInspection\":");
  });

  it("emits typed JSON command errors for malformed status args before health or network work", async () => {
    const h = createHarness();

    await h.run("/realtime --server --json");
    await h.run("/realtime --state --json");
    await h.run("/realtime --bogus --json");
    await h.run("/realtime --timeout-ms nope --json");
    await h.run("/realtime get rt-1 --timeout-ms 99 --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime --server --json",
          token: "/realtime",
          reason: "missing-arguments",
          args: "--server --json",
          detail: "missing value for --server",
          flag: "--server",
          valid: expect.arrayContaining(["/realtime [<sessionId>] [--server <url>] [--live] [--json]"]),
          next: expect.objectContaining({
            commandsJson: "/commands realtime --json",
            status: "/realtime --json"
          })
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime --state --json",
          token: "/realtime",
          reason: "missing-arguments",
          args: "--state --json",
          detail: "missing value for --state",
          flag: "--state"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime --bogus --json",
          token: "/realtime",
          reason: "invalid-arguments",
          args: "--bogus --json",
          detail: "unknown option --bogus",
          flag: "--bogus",
          examples: expect.arrayContaining(["/realtime --json"])
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime --timeout-ms nope --json",
          token: "/realtime",
          reason: "invalid-arguments",
          args: "--timeout-ms nope --json",
          detail: "--timeout-ms expects a positive integer between 100 and 60000",
          flag: "--timeout-ms"
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime get rt-1 --timeout-ms 99 --json",
          token: "/realtime",
          subcommand: "get",
          reason: "invalid-arguments",
          args: "get rt-1 --timeout-ms 99 --json",
          detail: "--timeout-ms expects a positive integer between 100 and 60000",
          flag: "--timeout-ms"
        })
      }
    ]);
    expect(h.output()).not.toContain("{\"realtime\":");
  });

  it("emits human command errors for malformed status args before health or network work", async () => {
    const h = createHarness();

    await h.run("/realtime --server");
    await h.run("/realtime --bogus");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([]);
    expect(h.output()).toContain("Command not run: /realtime missing value for --server.");
    expect(h.output()).toContain("Command not run: /realtime unknown option --bogus.");
    expect(h.output()).toContain("Search: /help realtime");
  });

  it("emits typed JSON command errors for invalid attach without mutating or persisting", async () => {
    const h = createHarness();

    await h.run("/realtime attach --json");
    await h.run("/realtime attach rt_missing_server --json");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime attach --json",
          token: "/realtime",
          subcommand: "attach",
          reason: "missing-arguments",
          args: "attach --json",
          detail: "missing remote realtime session id",
          valid: expect.arrayContaining(["/realtime attach <sessionId> --server <url>"]),
          next: expect.objectContaining({
            commandsJson: "/commands realtime --json",
            status: "/realtime --json"
          })
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime attach rt_missing_server --json",
          token: "/realtime",
          subcommand: "attach",
          reason: "missing-arguments",
          args: "attach rt_missing_server --json",
          detail: "missing realtime server",
          examples: expect.arrayContaining(["/realtime attach rt_123 --server http://localhost:8787 --json"])
        })
      }
    ]);
    expect(h.output()).not.toContain("{\"realtime\":{\"ok\":false");
  });

  it("emits human command errors for invalid attach without mutating or persisting", async () => {
    const h = createHarness();

    await h.run("/realtime attach");
    await h.run("/realtime attach rt_missing_server");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([]);
    expect(h.output()).toContain("Command not run: /realtime attach missing remote realtime session id.");
    expect(h.output()).toContain("Command not run: /realtime attach missing realtime server.");
    expect(h.output()).toContain("Search: /help realtime");
  });

  it("uses global JSON mode for missing attach required values", async () => {
    const h = createHarness(true);

    await h.run("/realtime attach");

    expect(h.fetchCalls()).toBe(0);
    expect(h.store.updates).toBe(0);
    expect(h.setAttachmentCalls).toEqual([]);
    expect(h.attachment()).toBeUndefined();
    expect(jsonLines(h.output())).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/realtime attach",
          token: "/realtime",
          subcommand: "attach",
          reason: "missing-arguments",
          args: "attach",
          detail: "missing remote realtime session id"
        })
      }
    ]);
  });
});

function createHarness(
  globalJson = false,
  options: {
    readonly attachment?: ChatSessionRealtimeAttachment;
    readonly fetch?: typeof fetch;
    readonly buildHealthRef?: RealtimeSlashCommandInput["buildHealthRef"];
    readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  } = {}
): RealtimeHarness {
  const workspaceRoot = mkdtempSync(path.join(tmpdir(), "omega-realtime-surface-"));
  const chunks: string[] = [];
  const store = new CountingDurableRunStore();
  const setAttachmentCalls: (ChatSessionRealtimeAttachment | undefined)[] = [];
  let attachment: ChatSessionRealtimeAttachment | undefined = options.attachment;
  let fetchCalls = 0;
  const fetchUrls: string[] = [];
  const input: RealtimeSlashCommandInput = {
    io: {
      stdout: {
        write(value: string): boolean {
          chunks.push(value);
          return true;
        }
      },
      fetch: async (request, init) => {
        fetchCalls += 1;
        fetchUrls.push(String(request));
        if (options.fetch !== undefined) {
          return await options.fetch(request, init);
        }
        throw new Error("attach validation must not probe the network");
      }
    },
    json: globalJson,
    workspaceRoot,
    projectId: "project-a",
    sessionId: "chat-session-a",
    getAgentId: () => "omega-chat",
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    sessionStore: store,
    sessionRecordId: "durable-session-a",
    getAttachment: () => attachment,
    setAttachment: (next) => {
      setAttachmentCalls.push(next);
      attachment = next;
    },
    buildHealthRef: options.buildHealthRef ?? (async () => {
      throw new Error("attach validation should not build status health");
    }),
    ...(options.lastWorkflowReceipt !== undefined
      ? { getLastWorkflowReceipt: () => options.lastWorkflowReceipt }
      : {}),
    now: () => "2026-06-19T00:00:00.000Z"
  };
  const command = createRealtimeSlashCommand<undefined>(input);
  const harness: RealtimeHarness = {
    store,
    setAttachmentCalls,
    attachment: () => attachment,
    fetchCalls: () => fetchCalls,
    fetchUrls: () => fetchUrls,
    output: () => chunks.join(""),
    run: (line) => Promise.resolve(command.run(line, undefined)),
    cleanup: () => {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  };
  harnesses.push(harness);
  return harness;
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}
