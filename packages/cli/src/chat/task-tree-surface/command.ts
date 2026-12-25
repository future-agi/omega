import type { JsonObject } from "@omega/core";
import { slashToken, type ChatSlashCommand } from "../../chat-slash-registry.js";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import { selectTaskTreeReceipt } from "../task-tree-receipts-tool.js";
import {
  inspectTaskTreeStatus,
  taskTreeStatusResult,
} from "../task-tree-status-tool.js";
import { writePlainOut as writeOut } from "../utils.js";
import { buildWorkflowCockpitSummary } from "../workflow-cockpit-summary.js";
import {
  formatInvalidTaskTreeReceipt,
  formatNoTaskTreeReceipt,
  formatTaskTreeCommandError,
  formatTaskTreeOperatorDriveReceipt,
  formatTaskTreeOperatorRunReceipt,
  formatTaskTreeStatusHuman,
} from "./format.js";
import { parseTaskTreeArgs } from "./input.js";
import type { TaskTreeOperatorRunRoute, TaskTreeSlashCommandInput } from "./types.js";
import {
  formatTaskTreeBoundedEndLines,
  runTaskTreeUntilDoneCommand,
  withTaskTreeStillWorking,
  type TaskTreeUntilDoneCommandRequest,
} from "../task-tree-run/until-done-command.js";

export function createTaskTreeSlashCommand<Ctx>(
  input: TaskTreeSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/task-tree",
    aliases: ["/tree"],
    summary: "run, continue, or inspect durable task-tree work",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const token = slashToken(line) || "/task-tree";
      const parsed = parseTaskTreeArgs(input, line, token);
      if (!parsed.ok) {
        writeOut(input.io, formatTaskTreeCommandError(line, parsed));
        return;
      }
      if (parsed.mode === "run") {
        if (input.runTaskTree === undefined) {
          writeOut(input.io, formatTaskTreeOperatorRunReceipt({
            ok: false,
            protocol: "omega-chat-task-tree-operator-run/v0",
            mode: "operator-run",
            command: "/task-tree run",
            task: parsed.task,
            route: parsed.route,
            tool: "run_task_tree",
            toolAvailable: false,
            error: "run_task_tree runtime is unavailable in this chat surface",
            persistedReceipts: [],
            receiptCount: input.getReceipts().length,
            nextActions: [
              "Run a normal complex chat turn so Omega can route through run_task_tree.",
              "Inspect /capabilities --json and /tools --json before claiming task-tree execution.",
            ],
            execution: {
              chatTurnQueued: false,
              providerCalls: false,
              usesExistingToolRuntime: false,
              startsBackgroundLanes: false,
              mayUseSociety: false,
              mayUseElasticSociety: false,
            },
            safety: {
              commandOnly: true,
              commandsNotExecutedByShell: true,
              usesToolRuntime: true,
              directShell: false,
              directWrites: false,
              mayStartBackgroundWork: false,
              downstreamApprovalsStillApply: true,
              liveNetwork: false,
            },
          }, parsed.json));
          return;
        }
        if (parsed.untilDone === true) {
          if (input.driveTaskTree === undefined) {
            writeOut(input.io, "\n  Command not run: --until-done drives the tree with drive_task_tree, which this chat surface does not have.\n  Run it without --until-done.\n\n");
            return;
          }
          await runTaskTreeUntilDoneCommand(input, { mode: "run", ...untilDoneRequest(parsed), task: parsed.task });
          return;
        }
        const runTaskTree = input.runTaskTree;
        const result = await withTaskTreeStillWorking(input, parsed.json, "/task-tree run", () => runTaskTree({
          task: parsed.task,
          route: parsed.route,
          json: parsed.json,
          ...(parsed.waitMs !== undefined ? { waitMs: parsed.waitMs } : {}),
          ...(parsed.maxSteps !== undefined ? { maxSteps: parsed.maxSteps } : {}),
          ...(parsed.maxLaunches !== undefined ? { maxLaunches: parsed.maxLaunches } : {}),
        }));
        writeOut(input.io, formatTaskTreeOperatorRunReceipt(result.receipt, parsed.json));
        if (!parsed.json) {
          // F-TREE-07 — the bounded run says whether the tree it started is done; when it is not, what still runs and how to continue.
          const started = result.receipt.persistedReceipts[0];
          writeOut(input.io, formatTaskTreeBoundedEndLines(input, started !== undefined ? { id: started } : undefined, result.receipt.result, result.receipt.error));
        }
        return;
      }
      if (parsed.mode === "drive") {
        if (input.driveTaskTree === undefined) {
          writeOut(input.io, formatTaskTreeOperatorDriveReceipt({
            ok: false,
            protocol: "omega-chat-task-tree-operator-drive/v0",
            mode: "operator-drive",
            command: "/task-tree drive",
            selector: {
              latest: parsed.latest,
              ...(parsed.receiptId !== undefined ? { receiptId: parsed.receiptId } : {}),
            },
            route: parsed.route,
            tool: "drive_task_tree",
            toolAvailable: false,
            error: "drive_task_tree runtime is unavailable in this chat surface",
            receiptCount: input.getReceipts().length,
            nextActions: [
              "Run a normal complex chat turn so Omega can continue through drive_task_tree.",
              "Inspect /capabilities --json and /tools --json before claiming task-tree continuation.",
            ],
            execution: {
              chatTurnQueued: false,
              providerCalls: false,
              usesExistingToolRuntime: false,
              mayStartBackgroundLanes: false,
              mayRunDirectNodes: false,
              mayUseSociety: false,
              mayUseElasticSociety: false,
            },
            safety: {
              commandOnly: true,
              commandsNotExecutedByShell: true,
              usesToolRuntime: true,
              directShell: false,
              directWrites: false,
              mayStartBackgroundWork: false,
              downstreamApprovalsStillApply: true,
              liveNetwork: false,
            },
          }, parsed.json));
          return;
        }
        if (parsed.untilDone === true) {
          await runTaskTreeUntilDoneCommand(input, {
            mode: "drive",
            ...untilDoneRequest(parsed),
            ...(parsed.receiptId !== undefined ? { receiptId: parsed.receiptId } : {}),
          });
          return;
        }
        const driveTaskTree = input.driveTaskTree;
        const result = await withTaskTreeStillWorking(input, parsed.json, "/task-tree drive", () => driveTaskTree({
          latest: parsed.latest,
          ...(parsed.receiptId !== undefined ? { receiptId: parsed.receiptId } : {}),
          route: parsed.route,
          json: parsed.json,
          ...(parsed.waitMs !== undefined ? { waitMs: parsed.waitMs } : {}),
          ...(parsed.maxSteps !== undefined ? { maxSteps: parsed.maxSteps } : {}),
          ...(parsed.maxLaunches !== undefined ? { maxLaunches: parsed.maxLaunches } : {}),
        }));
        writeOut(input.io, formatTaskTreeOperatorDriveReceipt(result.receipt, parsed.json));
        if (!parsed.json) {
          writeOut(input.io, formatTaskTreeBoundedEndLines(input, parsed.receiptId !== undefined ? { id: parsed.receiptId } : { latest: true }, result.receipt.result));
        }
        return;
      }
      const receipts = input.getReceipts();
      const workflow = input.getLastWorkflowReceipt !== undefined
        ? buildWorkflowCockpitSummary(input.getLastWorkflowReceipt())
        : undefined;
      const selected = selectTaskTreeReceipt(receipts, {
        ...(parsed.receiptId !== undefined ? { id: parsed.receiptId } : {}),
        ...(parsed.latest ? { latest: true } : {}),
      });
      if (selected === undefined) {
        writeOut(input.io, formatNoTaskTreeReceipt(parsed.json, receipts.length, parsed.receiptId, workflow));
        return;
      }
      const dispatch = parseTaskTreeDispatchReceipt(selected.receipt);
      if (dispatch === undefined) {
        writeOut(input.io, formatInvalidTaskTreeReceipt(parsed.json, selected, workflow));
        return;
      }
      await input.waitForRunningBackgroundTasks?.(100);
      const status = inspectTaskTreeStatus({
        dispatch,
        tasks: input.getBackgroundTasks(),
      });
      const result = taskTreeStatusResult({
        request: {
          dispatch,
          waitMs: 100,
          selector: {
            ...(parsed.receiptId !== undefined ? { receiptId: parsed.receiptId } : {}),
            ...(parsed.latest ? { latest: true } : {}),
          },
        },
        status,
        ...(input.getTools !== undefined ? { tools: input.getTools() } : {}),
      });
      const receipt: JsonObject = {
        ...result,
        receiptId: selected.id,
        receiptCreatedAt: selected.createdAt,
        receiptCount: receipts.length,
        ...(workflow !== undefined ? { workflow: workflow as unknown as JsonObject } : {}),
        command: parsed.receiptId !== undefined
          ? `/task-tree --receipt-id ${selected.id} --json`
          : "/task-tree --json",
      };
      writeOut(input.io, parsed.json
        ? `${JSON.stringify({ taskTree: receipt })}\n`
        : formatTaskTreeStatusHuman(receipt, selected, status, workflow));
    },
  };
}

function untilDoneRequest(parsed: {
  readonly route: TaskTreeOperatorRunRoute;
  readonly json: boolean;
  readonly budgetMs?: number;
  readonly maxSteps?: number;
  readonly waitMs?: number;
  readonly maxLaunches?: number;
}): Omit<TaskTreeUntilDoneCommandRequest, "mode"> {
  return {
    route: parsed.route,
    json: parsed.json,
    ...(parsed.budgetMs !== undefined ? { budgetMs: parsed.budgetMs } : {}),
    ...(parsed.maxSteps !== undefined ? { maxSteps: parsed.maxSteps } : {}),
    ...(parsed.waitMs !== undefined ? { waitMs: parsed.waitMs } : {}),
    ...(parsed.maxLaunches !== undefined ? { maxLaunches: parsed.maxLaunches } : {}),
  };
}
