import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  createFrameworkBundle,
  defineWorkflow,
  frameworkBundleToFiles,
  outputStep
} from "@omega/core";
import { frameworkCommand, type FrameworkCommandIo } from "./framework-command.js";

describe("framework CLI command", () => {
  it("checks portable framework bundle manifests and CLI optimization references", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-"));
    try {
      const manifestPath = await writeFrameworkBundle(tmp);

      const checked = await runFrameworkCommand(["check", manifestPath, "--json"]);

      expect(checked.result).toMatchObject({
        passed: true,
        errors: 0,
        counts: {
          agent_spec: 2,
          workflow: 1,
          workflow_eval_suite: 1,
          workflow_optimization_plan: 1
        }
      });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("materializes a portable framework bundle from existing agent and workflow files", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-bundle-"));
    try {
      const drafter = agent({
        id: "cli-materialized-drafter",
        name: "CLI Materialized Drafter",
        instructions: "Draft.",
        memory: false
      });
      const reviewer = agent({
        id: "cli-materialized-reviewer",
        name: "CLI Materialized Reviewer",
        instructions: "Review.",
        memory: false
      });
      const workflow = defineWorkflow({
        id: "cli-materialized-review-flow",
        name: "CLI Materialized Review Flow",
        steps: [
          agentStep("draft", drafter),
          agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
          outputStep("final", { inputFrom: "nodes.review.content" })
        ]
      });
      const specPath = path.join(tmp, "omega.agent.json");
      const reviewerSpecPath = path.join(tmp, "omega.reviewer.json");
      const workflowPath = path.join(tmp, "omega.workflow.json");
      const outDir = path.join(tmp, "framework");
      await writeFile(specPath, `${JSON.stringify(drafter.spec, null, 2)}\n`, "utf8");
      await writeFile(reviewerSpecPath, `${JSON.stringify(reviewer.spec, null, 2)}\n`, "utf8");
      await writeFile(workflowPath, `${JSON.stringify(workflow.workflow, null, 2)}\n`, "utf8");

      const bundled = await runFrameworkCommand([
        "bundle",
        "--spec",
        specPath,
        "--spec",
        reviewerSpecPath,
        "--workflow",
        workflowPath,
        "--id",
        "cli-materialized",
        "--name",
        "CLI Materialized",
        "--out-dir",
        outDir,
        "--json"
      ]);

      expect(bundled).toMatchObject({
        action: "framework.bundle",
        result: {
          passed: true,
          counts: {
            agent_spec: 2,
            workflow: 1,
            workflow_optimization_plan: 1
          }
        }
      });
      const manifest = JSON.parse(await readFile(path.resolve(bundled.manifestPath), "utf8"));
      expect(manifest).toMatchObject({
        id: "cli-materialized",
        metadata: {
          omega: {
            framework: {
              releaseCommandPlan: expect.objectContaining({ id: "cli-materialized-release-command-plan" })
            }
          }
        }
      });
      const planned = await runFrameworkCommand(["commands", bundled.manifestPath, "--json"]);
      expect(planned.commandPlan.commands.some((command: { args: string[] }) => command.args.includes("release"))).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("returns a failing check when a manifest file is missing", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-missing-"));
    try {
      const manifestPath = await writeFrameworkBundle(tmp, { skipOneAgent: true });

      const checked = await runFrameworkCommand(["check", manifestPath, "--json"], 1);

      expect(checked.result.passed).toBe(false);
      expect(checked.result.issues.map((issue: { message: string }) => issue.message).join("\n")).toContain("Manifest file is missing");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints the generated framework command plan", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-commands-"));
    try {
      const manifestPath = await writeFrameworkBundle(tmp);

      const planned = await runFrameworkCommand(["commands", manifestPath, "--json"]);
      const releaseCommand = planned.commandPlan.commands.find((command: { args: string[] }) => command.args.includes("release"));

      expect(planned).toMatchObject({
        action: "framework.commands",
        result: { passed: true },
        commandPlan: {
          id: "cli-bundle-release-command-plan",
          stores: { releaseStore: ".omega/releases.json" }
        }
      });
      expect(releaseCommand.args).toEqual(expect.arrayContaining([
        "omega",
        "release",
        "create",
        "--framework-check-result",
        ".omega/framework/cli-bundle.framework-check.json"
      ]));
      expect(releaseCommand.stdoutPath).toContain(".omega/framework/");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("reports command-plan receipt status and the next ready command", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-status-"));
    const cwd = process.cwd();
    try {
      const manifestPath = await writeFrameworkBundle(tmp);
      process.chdir(tmp);

      const initial = await runFrameworkCommand(["status", manifestPath, "--json"]);

      expect(initial).toMatchObject({
        action: "framework.status",
        status: {
          state: "ready",
          completedCommands: 0,
          failedCommands: 0,
          nextCommandId: "cli-bundle-framework-check"
        }
      });
      expect(initial.status.readyCommands).toBeGreaterThan(0);
      expect(initial.status.blockedCommands).toBeGreaterThan(0);
      expect(initial.status.commands[0]).toMatchObject({
        state: "ready",
        missingProduces: [".omega/framework/cli-bundle.framework-check.json"]
      });

      const frameworkCheckReceipt = initial.status.commands[0].command.produces[0];
      await mkdir(path.dirname(path.resolve(frameworkCheckReceipt)), { recursive: true });
      await writeFile(
        path.resolve(frameworkCheckReceipt),
        `${JSON.stringify({ action: "framework.check", result: { passed: true } }, null, 2)}\n`,
        "utf8"
      );

      const progressed = await runFrameworkCommand(["status", manifestPath, "--json"]);
      expect(progressed.status).toMatchObject({
        state: "in_progress",
        completedCommands: 1,
        failedCommands: 0
      });
      expect(progressed.status.commands[0]).toMatchObject({
        state: "complete",
        receipts: [expect.objectContaining({ path: frameworkCheckReceipt, passed: true })]
      });

      await writeFile(
        path.resolve(frameworkCheckReceipt),
        `${JSON.stringify({
          protocol: "omega-builder-visual-proof/v0",
          status: "passed",
          generatedAt: "2026-05-30T09:05:00.000Z",
          surface: "builder-command-brief",
          checks: [{
            id: "desktop-command-continuity",
            status: "passed",
            assertions: ["saved command brief rendered", "no horizontal overflow"]
          }]
        }, null, 2)}\n`,
        "utf8"
      );

      const visualReceipt = await runFrameworkCommand(["status", manifestPath, "--json"]);
      expect(visualReceipt.status.commands[0]).toMatchObject({
        state: "complete",
        receipts: [
          expect.objectContaining({
            path: frameworkCheckReceipt,
            passed: true,
            summary: expect.stringContaining("omega-builder-visual-proof/v0")
          })
        ]
      });

      await writeFile(
        path.resolve(frameworkCheckReceipt),
        `${JSON.stringify({ action: "framework.check", result: { passed: false } }, null, 2)}\n`,
        "utf8"
      );

      const failed = await runFrameworkCommand(["status", manifestPath, "--json"], 1);
      expect(failed.status).toMatchObject({
        state: "failed",
        failedCommands: 1
      });
      expect(failed.status.commands[0]).toMatchObject({
        state: "failed",
        receipts: [expect.objectContaining({ path: frameworkCheckReceipt, passed: false })]
      });
    } finally {
      process.chdir(cwd);
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("prints the generated command plan as a shell script", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-framework-cli-script-"));
    try {
      const manifestPath = await writeFrameworkBundle(tmp);

      const output = await runFrameworkCommandText(["commands", manifestPath, "--script"]);

      expect(output).toContain("omega framework check dist/omega/omega.framework.json --json > .omega/framework/cli-bundle.framework-check.json");
      expect(output).toContain("omega release create");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function writeFrameworkBundle(tmp: string, options: { readonly skipOneAgent?: boolean } = {}): Promise<string> {
  const drafter = agent({
    id: "cli-bundle-drafter",
    name: "CLI Bundle Drafter",
    instructions: "Draft.",
    memory: false
  });
  const reviewer = agent({
    id: "cli-bundle-reviewer",
    name: "CLI Bundle Reviewer",
    instructions: "Review.",
    memory: false
  });
  const workflow = defineWorkflow({
    id: "cli-bundle-review-flow",
    name: "CLI Bundle Review Flow",
    steps: [
      agentStep("draft", drafter),
      agentStep("review", reviewer, { inputFrom: "nodes.draft.content" }),
      outputStep("final", { inputFrom: "nodes.review.content" })
    ]
  });
  const bundle = createFrameworkBundle({
    id: "cli-bundle",
    name: "CLI Bundle",
    agents: [drafter],
    workflows: [workflow],
    cases: [{ id: "smoke", input: "omega" }]
  });
  const files = frameworkBundleToFiles(bundle, { basePath: "dist/omega" });
  for (const file of files) {
    if (options.skipOneAgent && file.kind === "agent_spec") {
      continue;
    }
    const diskPath = path.join(tmp, file.path);
    await mkdir(path.dirname(diskPath), { recursive: true });
    await writeFile(diskPath, `${JSON.stringify(file.content, null, 2)}\n`, "utf8");
  }
  return path.join(tmp, "dist", "omega", "omega.framework.json");
}

async function runFrameworkCommand(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const io: FrameworkCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  const code = await frameworkCommand(args, io);
  expect(code).toBe(expectedCode);
  return JSON.parse(chunks.join("")) as any;
}

async function runFrameworkCommandText(args: string[], expectedCode = 0): Promise<string> {
  const chunks: string[] = [];
  const io: FrameworkCommandIo = {
    stdout: {
      write(chunk: string): void {
        chunks.push(chunk);
      }
    }
  };
  const code = await frameworkCommand(args, io);
  expect(code).toBe(expectedCode);
  return chunks.join("");
}
