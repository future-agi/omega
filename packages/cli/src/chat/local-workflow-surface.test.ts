import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createLocalWorkflowSlashCommands } from "./local-workflow-surface.js";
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

function localWorkflowSurface(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const shellCalls: Array<{ readonly command: string; readonly json: boolean }> = [];
  const listCalls: Array<{ readonly path: string; readonly json: boolean }> = [];
  const registry = new ChatSlashRegistry<void>().registerAll(createLocalWorkflowSlashCommands<void>({
    io: { stdout: out.stdout },
    json: globalJson,
    workspaceRoot: "/workspace",
    runShell: async (command, json) => {
      shellCalls.push({ command, json });
    },
    listFiles: async (path, json) => {
      listCalls.push({ path, json });
    },
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  }));
  return { registry, shellCalls, listCalls, out };
}

describe("local workflow chat surface", () => {
  it("uses only boundary --json tokens as receipt controls and preserves interior shell/path text", async () => {
    const surface = localWorkflowSurface();

    await expect(surface.registry.dispatch("/run --json npm --json test --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/test node test --json reporter --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/git status --json --short --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/ls fixtures --json logs --json", undefined)).resolves.toBe(true);

    expect(surface.shellCalls).toEqual([
      { command: "npm --json test", json: true },
      { command: "node test --json reporter", json: true },
      { command: "git status --json --short", json: true }
    ]);
    expect(surface.listCalls).toEqual([
      { path: "fixtures --json logs", json: true }
    ]);
    expect(surface.out.text()).toBe("");
  });

  it("emits typed missing-argument command errors for missing local workflow inputs", async () => {
    const surface = localWorkflowSurface();

    await expect(surface.registry.dispatch("/run --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/test --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/lint --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/git --json", undefined)).resolves.toBe(true);

    expect(surface.out.text().split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/run --json",
          token: "/run",
          reason: "missing-arguments",
          args: "--json",
          detail: "missing shell command",
          valid: ["/run <command>", "/run <command> --json"],
          examples: ["/run pnpm test", "/run git status --short --json"],
          next: {
            help: "/help run",
            commandsJson: "/commands run --json"
          }
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/test --json",
          token: "/test",
          reason: "missing-arguments",
          args: "--json",
          detail: "missing test command",
          valid: ["/test <command>", "/test <command> --json"],
          examples: ["/test pnpm test", "/test npm test --json"],
          next: {
            help: "/help test",
            commandsJson: "/commands test --json"
          }
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/lint --json",
          token: "/lint",
          reason: "missing-arguments",
          args: "--json",
          detail: "missing lint command",
          valid: ["/lint <command>", "/lint <command> --json"],
          examples: ["/lint pnpm lint", "/lint npm run lint --json"],
          next: {
            help: "/help lint",
            commandsJson: "/commands lint --json"
          }
        })
      },
      {
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/git --json",
          token: "/git",
          reason: "missing-arguments",
          args: "--json",
          detail: "missing git arguments",
          valid: ["/git <args>", "/git <args> --json"],
          examples: ["/git status --short", "/git diff --stat --json"],
          next: {
            help: "/help git",
            commandsJson: "/commands git --json"
          }
        })
      }
    ]);
    expect(surface.shellCalls).toEqual([]);
  });

  it("uses global JSON mode for local workflow missing-argument errors", async () => {
    const surface = localWorkflowSurface(true);

    await expect(surface.registry.dispatch("/run", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/test", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/lint", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/git", undefined)).resolves.toBe(true);

    expect(surface.out.text().split("\n").filter(Boolean).map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        commandError: expect.objectContaining({
          input: "/run",
          token: "/run",
          reason: "missing-arguments",
          detail: "missing shell command"
        })
      },
      {
        commandError: expect.objectContaining({
          input: "/test",
          token: "/test",
          reason: "missing-arguments",
          detail: "missing test command"
        })
      },
      {
        commandError: expect.objectContaining({
          input: "/lint",
          token: "/lint",
          reason: "missing-arguments",
          detail: "missing lint command"
        })
      },
      {
        commandError: expect.objectContaining({
          input: "/git",
          token: "/git",
          reason: "missing-arguments",
          detail: "missing git arguments"
        })
      }
    ]);
    expect(surface.shellCalls).toEqual([]);
  });

  it("prints human missing-argument guidance for local workflow commands", async () => {
    const surface = localWorkflowSurface();

    await expect(surface.registry.dispatch("/run", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/test", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/lint", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/git", undefined)).resolves.toBe(true);

    expect(surface.out.text()).toContain("Command not run: /run missing shell command.");
    expect(surface.out.text()).toContain("Command not run: /test missing test command.");
    expect(surface.out.text()).toContain("Command not run: /lint missing lint command.");
    expect(surface.out.text()).toContain("Command not run: /git missing git arguments.");
    expect(surface.out.text()).toContain("Search: /help run");
    expect(surface.out.text()).toContain("Search: /help test");
    expect(surface.out.text()).toContain("Search: /help lint");
    expect(surface.out.text()).toContain("Search: /help git");
    expect(surface.shellCalls).toEqual([]);
  });

  it("threads workflow cockpit evidence through local workflow JSON preflight and command errors", async () => {
    const surface = localWorkflowSurface(false, localWorkflowReceipt());

    await expect(surface.registry.dispatch("/run --json npm test --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/ls src/chat --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/git --json", undefined)).resolves.toBe(true);

    const records = jsonLines(surface.out.text());
    expect(records[0]).toMatchObject({
      localWorkflow: {
        protocol: "omega-chat-local-workflow/v0",
        command: "/run",
        invokedAs: "/run --json npm test --json",
        target: { kind: "shell", command: "npm test" },
        execution: {
          modelTurn: false,
          pendingTurnQueued: false,
          runsShell: true,
          listsFiles: false,
          governed: true
        },
        workflow: {
          summary: "needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.",
          blocker: "needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.",
          last: { available: true }
        }
      }
    });
    expect(records[1]).toMatchObject({
      localWorkflow: {
        command: "/ls",
        target: { kind: "list", path: "src/chat" },
        execution: {
          modelTurn: false,
          runsShell: false,
          listsFiles: true
        },
        workflow: {
          summary: "needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.",
          last: { available: true }
        }
      }
    });
    expect(records[2]).toMatchObject({
      commandError: {
        input: "/git --json",
        token: "/git",
        reason: "missing-arguments",
        workflow: {
          summary: "needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.",
          blocker: "needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.",
          last: { available: true }
        }
      }
    });
    expect(surface.shellCalls).toEqual([{ command: "npm test", json: true }]);
    expect(surface.listCalls).toEqual([{ path: "src/chat", json: true }]);
  });

  it("prints workflow cockpit evidence before human local workflow execution", async () => {
    const surface = localWorkflowSurface(false, localWorkflowReceipt());

    await expect(surface.registry.dispatch("/run npm test", undefined)).resolves.toBe(true);

    expect(surface.out.text()).toContain("local workflow: /run -> governed shell: npm test");
    expect(surface.out.text()).toContain("workflow: needs setup: next action Inspect /run npm test --json before claiming local workflow readiness.");
    expect(surface.out.text()).toContain("inspect=/route last --json");
    expect(surface.shellCalls).toEqual([{ command: "npm test", json: false }]);
  });
});

function jsonLines(output: string): unknown[] {
  return output
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

function localWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "local workflow execution readiness",
      signalCount: 3,
      signals: ["run", "test", "local workflow"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-local-workflow",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /run npm test --json before claiming local workflow readiness."]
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
