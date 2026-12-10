import { describe, expect, it } from "vitest";
import { buildModePrompt, createWorkflowModeSlashCommands, type WorkflowModeSlashContext } from "./workflow-mode-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function createHarness(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt): {
  readonly out: ReturnType<typeof capture>;
  readonly ctx: WorkflowModeSlashContext;
  readonly run: (line: string) => void;
} {
  const out = capture();
  const ctx: WorkflowModeSlashContext = { pendingTurnInput: undefined };
  const commands = createWorkflowModeSlashCommands<WorkflowModeSlashContext>({
    io: { stdout: out.stdout },
    json: globalJson,
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  });
  return {
    out,
    ctx,
    run(line: string): void {
      const token = line.trim().split(/\s+/, 1)[0] ?? "";
      const command = commands.find((candidate) => candidate.name === token);
      if (command === undefined) {
        throw new Error(`No command for ${line}`);
      }
      void command.run(line, ctx);
    }
  };
}

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

describe("workflow mode slash surface", () => {
  it("emits typed JSON command errors for missing workflow prompts", () => {
    for (const { line, token, detail } of [
      { line: "/ask --json", token: "/ask", detail: "missing_question" },
      { line: "/code --json", token: "/code", detail: "missing_task" },
      { line: "/architect --json", token: "/architect", detail: "missing_problem" }
    ]) {
      const h = createHarness();

      h.run(line);

      expect(h.ctx.pendingTurnInput).toBeUndefined();
      expect(jsonLines(h.out.text())[0]).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: line,
          token,
          reason: "missing-arguments",
          args: "--json",
          detail,
          valid: expect.arrayContaining(["--json"]),
          next: {
            help: `/help ${token.slice(1)}`,
            commandsJson: `/commands ${token.slice(1)} --json`
          }
        })
      });
    }
  });

  it("uses global JSON mode and human errors for missing workflow prompts", () => {
    const json = createHarness(true);
    json.run("/code");

    expect(json.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(json.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/code",
        token: "/code",
        reason: "missing-arguments",
        detail: "missing_task"
      })
    });

    const human = createHarness();
    human.run("/architect");

    expect(human.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(human.out.text())).toEqual([]);
    expect(human.out.text()).toContain("Command not run: /architect missing problem.");
    expect(human.out.text()).toContain("Arguments: none");
    expect(human.out.text()).toContain("Search: /help architect");
  });

  it("emits typed JSON workflow previews without queueing a model turn", () => {
    for (const { line, command, mode, body } of [
      { line: "/ask explain --json", command: "/ask", mode: "ask", body: "explain" },
      { line: "/code fix parser --json", command: "/code", mode: "code", body: "fix parser" },
      { line: "/architect design --json", command: "/architect", mode: "architect", body: "design" }
    ] as const) {
      const h = createHarness();

      h.run(line);

      expect(h.ctx.pendingTurnInput).toBeUndefined();
      expect(jsonLines(h.out.text())[0]).toEqual({
        workflowModePreview: {
          protocol: "omega-chat-workflow-mode-preview/v0",
          command,
          mode,
          invokedAs: line,
          input: body,
          prompt: {
            included: false,
            chars: buildModePrompt(mode, body).length,
            sourceBuilder: "buildModePrompt"
          },
          execution: {
            status: "preview",
            modelTurn: false,
            pendingTurnQueued: false
          },
          safety: {
            noShell: true,
            noWrites: true,
            noLiveNetwork: true,
            noSecretReads: true
          },
          next: {
            queueTurn: `${command} ${body}`,
            help: `/help ${command.slice(1)}`,
            commandsJson: `/commands ${command.slice(1)} --json`
          }
        }
      });
    }
  });

  it("preserves non-JSON workflow prompts", () => {
    for (const { line, modeText, promptText } of [
      { line: "/ask explain parser errors", modeText: "Answer this in read-only ask mode.", promptText: "explain parser errors" },
      { line: "/code fix parser errors", modeText: "Work in code mode.", promptText: "fix parser errors" },
      { line: "/architect design parser refactor", modeText: "Work in architect mode.", promptText: "design parser refactor" }
    ]) {
      const h = createHarness();

      h.run(line);

      expect(h.out.text()).toBe("");
      expect(h.ctx.pendingTurnInput).toContain(modeText);
      expect(h.ctx.pendingTurnInput).toContain(promptText);
    }
  });

  it("preserves literal JSON flag text inside workflow prompts", () => {
    const h = createHarness();

    h.run("/code fix --json output handling");

    expect(h.out.text()).toBe("");
    expect(h.ctx.pendingTurnInput).toContain("fix --json output handling");
  });

  it("threads latest workflow cockpit evidence through previews, missing guidance, and queued prompts", () => {
    const receipt = workflowModeReceipt();
    const expectedWorkflow = {
      summary: "needs setup: next action Inspect /code fix parser --json before claiming mode routing readiness.",
      blocker: "needs setup: next action Inspect /code fix parser --json before claiming mode routing readiness.",
      last: expect.objectContaining({ available: true })
    };
    const preview = createHarness(false, receipt);

    preview.run("/code fix parser --json");

    expect(preview.ctx.pendingTurnInput).toBeUndefined();
    expect(jsonLines(preview.out.text())[0]).toEqual({
      workflowModePreview: expect.objectContaining({
        protocol: "omega-chat-workflow-mode-preview/v0",
        command: "/code",
        mode: "code",
        input: "fix parser",
        prompt: {
          included: false,
          chars: expect.any(Number),
          sourceBuilder: "buildWorkflowModePrompt"
        },
        workflowCockpit: expect.objectContaining(expectedWorkflow)
      })
    });
    expect((jsonLines(preview.out.text())[0] as { workflowModePreview: { prompt: { chars: number } } }).workflowModePreview.prompt.chars)
      .toBeGreaterThan(buildModePrompt("code", "fix parser").length);

    const missing = createHarness(false, receipt);
    missing.run("/architect --json");

    expect(jsonLines(missing.out.text())[0]).toEqual({
      commandError: expect.objectContaining({
        token: "/architect",
        reason: "missing-arguments",
        workflowCockpit: expect.objectContaining(expectedWorkflow)
      })
    });

    const queued = createHarness(false, receipt);
    queued.run("/ask explain parser");

    expect(queued.out.text()).toBe("");
    expect(queued.ctx.pendingTurnInput).toContain("explain parser");
    expect(queued.ctx.pendingTurnInput).toContain("Latest Omega workflow cockpit evidence:");
    expect(queued.ctx.pendingTurnInput).toContain("needs setup: next action Inspect /code fix parser --json before claiming mode routing readiness.");
  });
});

function workflowModeReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "workflow mode routing integration work",
      signalCount: 3,
      signals: ["mode", "task distribution", "workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-mode",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /code fix parser --json before claiming mode routing readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}
