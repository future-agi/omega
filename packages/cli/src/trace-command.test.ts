import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { traceCommand, type TraceCommandIo } from "./trace-command.js";

describe("trace CLI command", () => {
  it("reviews communication traces and can fail terminal gates", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-trace-cli-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      await writeFile(traceFile, `${JSON.stringify({ events: communicationEvents() }, null, 2)}\n`, "utf8");

      const reviewed = await runTraceCommand([
        "communication-review",
        "--trace-file",
        traceFile,
        "--trace-id",
        "trace_cli_1",
        "--require-commitments",
        "--check",
        "--json"
      ], 1);

      expect(reviewed).toMatchObject({
        action: "trace.communication_review",
        traceId: "trace_cli_1",
        events: 4,
        review: {
          status: "watch",
          summary: {
            counts: {
              messages: 1,
              tasks: 1,
              leases: 1,
              negotiations: 1,
              commitments: 0
            }
          },
          actions: expect.arrayContaining([
            expect.objectContaining({ kind: "capture_commitments" })
          ])
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes learning artifact plans from blocked communication reviews", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-trace-cli-learning-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      const planFile = path.join(tmp, "communication-learning-plan.json");
      await writeFile(traceFile, `${JSON.stringify({ events: societyResolutionEvents() }, null, 2)}\n`, "utf8");

      const reviewed = await runTraceCommand([
        "communication-review",
        "--trace-file",
        traceFile,
        "--trace-id",
        "trace_cli_society",
        "--agent-id",
        "agent_cli_learning",
        "--workflow-id",
        "release-flow",
        "--release-id",
        "release_cli_learning",
        "--learning-artifact-plan-out",
        planFile,
        "--json"
      ]);

      expect(reviewed).toMatchObject({
        action: "trace.communication_review",
        artifactPlanPath: planFile,
        review: {
          status: "blocked",
          actions: expect.arrayContaining([
            expect.objectContaining({ kind: "close_society_resolution_receipt" })
          ])
        },
        artifactPlan: {
          agentId: "agent_cli_learning",
          risk: "high",
          metadata: expect.objectContaining({
            source: "omega-cli",
            sourceKind: "communication_trace_review",
            traceId: "trace_cli_society",
            releaseId: "release_cli_learning"
          }),
          items: expect.arrayContaining([
            expect.objectContaining({ kind: "runbook_entry" }),
            expect.objectContaining({ kind: "release_checklist_item" }),
            expect.objectContaining({ kind: "workflow_eval_case" })
          ])
        }
      });

      const plan = JSON.parse(await readFile(planFile, "utf8")) as any;
      expect(plan).toMatchObject({
        id: reviewed.artifactPlan.id,
        metadata: expect.objectContaining({ traceId: "trace_cli_society" })
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints communication summaries without requiring review output", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-trace-cli-summary-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      await writeFile(traceFile, `${JSON.stringify(communicationEvents(), null, 2)}\n`, "utf8");

      const summarized = await runTraceCommand([
        "communication-summary",
        traceFile,
        "--trace-id",
        "trace_cli_1",
        "--json"
      ]);

      expect(summarized).toMatchObject({
        action: "trace.communication_summary",
        events: 4,
        summary: {
          total: 4,
          edges: [expect.objectContaining({ id: "Planner->Researcher" })]
        }
      });
      expect(summarized.review).toBeUndefined();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("redacts secret-shaped tokens in foreign span.custom name and status on trace get", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-trace-cli-span-secret-"));
    try {
      const traceFile = path.join(tmp, "traces.json");
      const nameSecret = ["sk", "proj", "abc123456789012345678901234567890"].join("-");
      const statusSecret = ["sk", "live", "xyz987654321098765432109876543210"].join("-");
      await writeFile(
        traceFile,
        `${JSON.stringify({
          events: [
            {
              id: "evt_span_1",
              traceId: "trace_foreign_span",
              runId: "run_foreign_span",
              kind: "span.custom",
              timestamp: "2026-06-01T00:00:01.000Z",
              data: {
                spanId: "sp_1",
                name: `fetch ${nameSecret}`,
                status: `err ${statusSecret}`,
                durationMs: 42,
                startTime: "2026-06-01T00:00:00.958Z"
              }
            }
          ]
        }, null, 2)}\n`,
        "utf8"
      );

      const chunks: string[] = [];
      const code = await traceCommand(
        ["get", "trace_foreign_span", "--trace-file", traceFile],
        {
          stdout: {
            write(chunk: string): void {
              chunks.push(chunk);
            }
          }
        }
      );
      expect(code).toBe(0);
      const out = chunks.join("");
      expect(out).not.toContain(nameSecret);
      expect(out).not.toContain(statusSecret);
      expect(out).toContain("42 ms");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runTraceCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const io: TraceCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  const code = await traceCommand(args, io);
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

function communicationEvents(): unknown[] {
  const endpoint = (id: string, name: string): { readonly id: string; readonly agentId: string; readonly name: string } => ({
    id: `agent:${id}`,
    agentId: id,
    name
  });
  return [
    {
      id: "evt_1",
      traceId: "trace_cli_1",
      runId: "run_cli_1",
      kind: "agent.message.sent",
      timestamp: "2026-01-01T00:00:01.000Z",
      data: {
        message: {
          from: endpoint("planner", "Planner"),
          to: endpoint("researcher", "Researcher"),
          intent: "delegation",
          contentSummary: "Collect release evidence."
        }
      }
    },
    {
      id: "evt_2",
      traceId: "trace_cli_1",
      runId: "run_cli_1",
      kind: "agent.task.delegated",
      timestamp: "2026-01-01T00:00:02.000Z",
      data: {
        task: {
          from: endpoint("planner", "Planner"),
          to: endpoint("researcher", "Researcher"),
          objective: "Collect release evidence.",
          status: "succeeded"
        }
      }
    },
    {
      id: "evt_3",
      traceId: "trace_cli_1",
      runId: "run_cli_1",
      kind: "agent.context_lease.created",
      timestamp: "2026-01-01T00:00:03.000Z",
      data: {
        contextLease: {
          issuer: endpoint("planner", "Planner"),
          holder: endpoint("researcher", "Researcher"),
          permissions: ["read", "cite"],
          refs: [{ kind: "trace", id: "trace_cli_1" }]
        }
      }
    },
    {
      id: "evt_4",
      traceId: "trace_cli_1",
      runId: "run_cli_1",
      kind: "agent.negotiation.updated",
      timestamp: "2026-01-01T00:00:04.000Z",
      data: {
        negotiation: {
          from: endpoint("planner", "Planner"),
          to: endpoint("researcher", "Researcher"),
          kind: "accept",
          taskId: "task_cli_1",
          message: "Accept narrower release scope."
        }
      }
    },
    {
      id: "evt_5",
      traceId: "trace_cli_2",
      runId: "run_cli_2",
      kind: "run.started",
      timestamp: "2026-01-01T00:00:05.000Z",
      data: {}
    }
  ];
}

function societyResolutionEvents(): unknown[] {
  return [
    {
      id: "evt_society",
      traceId: "trace_cli_society",
      runId: "run_cli_society",
      kind: "agent.society.formed",
      timestamp: "2026-05-30T00:00:00.000Z",
      data: {
        society: {
          id: "society_cli_release",
          purpose: "Decide whether release governance is complete.",
          policy: { quorum: 2, requireDissentCapture: true },
          members: [
            { endpoint: { id: "agent:planner", agentId: "planner", name: "Planner" }, role: "owner", required: true },
            { endpoint: { id: "agent:critic", agentId: "critic", name: "Critic" }, role: "dissent", required: true }
          ]
        }
      }
    },
    {
      id: "evt_delib",
      traceId: "trace_cli_society",
      runId: "run_cli_society",
      kind: "agent.society.deliberation",
      timestamp: "2026-05-30T00:00:01.000Z",
      data: {
        deliberation: {
          id: "delib_cli_release",
          societyId: "society_cli_release",
          topicId: "release",
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          stance: "support",
          statement: "Release looks ready."
        }
      }
    },
    {
      id: "evt_decision",
      traceId: "trace_cli_society",
      runId: "run_cli_society",
      kind: "agent.society.decision",
      timestamp: "2026-05-30T00:00:02.000Z",
      data: {
        decision: {
          id: "decision_cli_release",
          societyId: "society_cli_release",
          topicId: "release",
          question: "Promote the release?",
          status: "approved",
          rule: "quorum",
          quorum: 2,
          participantCount: 1,
          eligibleCount: 2,
          votes: [
            { voter: { id: "agent:planner", agentId: "planner", name: "Planner" }, stance: "support" }
          ]
        }
      }
    }
  ];
}
