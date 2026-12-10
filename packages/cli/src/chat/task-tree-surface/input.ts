import type { TaskTreeSlashCommandInput } from "./types.js";
import type { TaskTreeOperatorRunRoute } from "./types.js";
import { DEFAULT_TASK_TREE_ADVANCE_ROUTE } from "../task-tree-advance-tool.js";
import {
  TASK_TREE_ROUTE_CHOICES_DETAIL,
  isTaskTreeRouteChoice,
} from "../task-tree-route-schema.js";

export type ParsedTaskTreeArgs =
  | {
      readonly ok: true;
      readonly mode: "inspect";
      readonly json: boolean;
      readonly latest: boolean;
      readonly receiptId?: string;
    }
  | {
      readonly ok: true;
      readonly mode: "run";
      readonly json: boolean;
      readonly task: string;
      readonly route: TaskTreeOperatorRunRoute;
      readonly waitMs?: number;
      readonly maxSteps?: number;
      readonly maxLaunches?: number;
      /** F-TREE-07 — keep driving until the tree is done or a budget stops it. */
      readonly untilDone?: true;
      /** The `--until-done` time budget in ms. */
      readonly budgetMs?: number;
    }
  | {
      readonly ok: true;
      readonly mode: "drive";
      readonly json: boolean;
      readonly latest: boolean;
      readonly receiptId?: string;
      readonly route: TaskTreeOperatorRunRoute;
      readonly waitMs?: number;
      readonly maxSteps?: number;
      readonly maxLaunches?: number;
      readonly untilDone?: true;
      readonly budgetMs?: number;
    }
  | {
      readonly ok: false;
      readonly json: boolean;
      readonly token: string;
      readonly reason: "unexpected-arguments" | "missing-arguments";
      readonly args: string;
      readonly detail: string;
    };

export type TaskTreeCommandParseError = Extract<ParsedTaskTreeArgs, { readonly ok: false }>;

export function parseTaskTreeArgs(
  input: Pick<TaskTreeSlashCommandInput, "json">,
  line: string,
  token: string,
): ParsedTaskTreeArgs {
  const args = line.slice(token.length).trim().split(/\s+/).filter(Boolean);
  let json = input.json;
  if (args[0] === "run") {
    return parseTaskTreeRunArgs(args.slice(1), token, json);
  }
  if (args[0] === "drive" || args[0] === "continue") {
    return parseTaskTreeDriveArgs(args.slice(1), token, json, args[0]);
  }
  let latest = false;
  let receiptId: string | undefined;
  const unexpected: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--latest") {
      latest = true;
      continue;
    }
    if (arg === "--receipt-id" || arg === "--id") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return {
          ok: false,
          json,
          token,
          reason: "missing-arguments",
          args: args.join(" "),
          detail: `${arg} requires a task-tree receipt id`,
        };
      }
      receiptId = next;
      i += 1;
      continue;
    }
    if (!arg.startsWith("--") && receiptId === undefined) {
      receiptId = arg;
      continue;
    }
    unexpected.push(arg);
  }
  if (unexpected.length > 0) {
    return {
      ok: false,
      json,
      token,
      reason: "unexpected-arguments",
      args: args.join(" "),
      detail: "/task-tree only accepts --json, --latest, --receipt-id <id>, or a bare receipt id",
    };
  }
  return {
    ok: true,
    mode: "inspect",
    json,
    latest: receiptId === undefined || latest,
    ...(receiptId !== undefined ? { receiptId } : {}),
  };
}

function parseTaskTreeDriveArgs(
  args: readonly string[],
  token: string,
  globalJson: boolean,
  verb: "drive" | "continue",
): ParsedTaskTreeArgs {
  let json = globalJson;
  let latest = true;
  let receiptId: string | undefined;
  let route: TaskTreeOperatorRunRoute = DEFAULT_TASK_TREE_ADVANCE_ROUTE;
  let waitMs: number | undefined;
  let maxSteps: number | undefined;
  let maxLaunches: number | undefined;
  let untilDone = false;
  let budgetMs: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--until-done") {
      untilDone = true;
      continue;
    }
    if (arg === "--latest" || arg === "latest") {
      latest = true;
      continue;
    }
    if (arg === "--receipt-id" || arg === "--id") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return missingTaskTreeDriveArgument(token, verb, args, json, `${arg} requires a task-tree receipt id`);
      }
      receiptId = next;
      latest = false;
      i += 1;
      continue;
    }
    if (arg === "--route") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return missingTaskTreeDriveArgument(token, verb, args, json, `--route requires ${TASK_TREE_ROUTE_CHOICES_DETAIL}`);
      }
      const parsed = parseTaskTreeOperatorRunRoute(next);
      if (parsed === undefined) {
        return unexpectedTaskTreeDriveArgument(token, verb, args, json, `unknown route ${next}`);
      }
      route = parsed;
      i += 1;
      continue;
    }
    if (arg === "--wait-ms" || arg === "--max-steps" || arg === "--max-launches" || arg === "--budget-ms") {
      const next = args[i + 1];
      const value = parseIntegerAtLeast(next, arg === "--wait-ms" ? 0 : 1);
      if (value === undefined) {
        return missingTaskTreeDriveArgument(token, verb, args, json, `${arg} requires a positive integer`);
      }
      if (arg === "--wait-ms") {
        waitMs = value;
      } else if (arg === "--budget-ms") {
        budgetMs = value;
      } else if (arg === "--max-steps") {
        maxSteps = value;
      } else {
        maxLaunches = value;
      }
      i += 1;
      continue;
    }
    if (!arg.startsWith("--") && receiptId === undefined) {
      receiptId = arg;
      latest = false;
      continue;
    }
    if (arg.startsWith("--")) {
      return unexpectedTaskTreeDriveArgument(token, verb, args, json, `unknown option ${arg}`);
    }
    return unexpectedTaskTreeDriveArgument(token, verb, args, json, `unexpected receipt selector ${arg}`);
  }
  if (budgetMs !== undefined && !untilDone) {
    return missingTaskTreeDriveArgument(token, verb, args, json, "--budget-ms needs --until-done");
  }
  return {
    ok: true,
    mode: "drive",
    json,
    latest,
    ...(receiptId !== undefined ? { receiptId } : {}),
    route,
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxLaunches !== undefined ? { maxLaunches } : {}),
    ...(untilDone ? { untilDone: true as const } : {}),
    ...(budgetMs !== undefined ? { budgetMs } : {}),
  };
}

function parseTaskTreeRunArgs(
  args: readonly string[],
  token: string,
  globalJson: boolean,
): ParsedTaskTreeArgs {
  let json = globalJson;
  let route: TaskTreeOperatorRunRoute = DEFAULT_TASK_TREE_ADVANCE_ROUTE;
  let waitMs: number | undefined;
  let maxSteps: number | undefined;
  let maxLaunches: number | undefined;
  let untilDone = false;
  let budgetMs: number | undefined;
  const task: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--until-done") {
      untilDone = true;
      continue;
    }
    if (arg === "--route") {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        return missingTaskTreeRunArgument(token, args, json, `--route requires ${TASK_TREE_ROUTE_CHOICES_DETAIL}`);
      }
      const parsed = parseTaskTreeOperatorRunRoute(next);
      if (parsed === undefined) {
        return unexpectedTaskTreeRunArgument(token, args, json, `unknown route ${next}`);
      }
      route = parsed;
      i += 1;
      continue;
    }
    if (arg === "--wait-ms" || arg === "--max-steps" || arg === "--max-launches" || arg === "--budget-ms") {
      const next = args[i + 1];
      const value = parseIntegerAtLeast(next, arg === "--wait-ms" ? 0 : 1);
      if (value === undefined) {
        return missingTaskTreeRunArgument(token, args, json, `${arg} requires a positive integer`);
      }
      if (arg === "--wait-ms") {
        waitMs = value;
      } else if (arg === "--budget-ms") {
        budgetMs = value;
      } else if (arg === "--max-steps") {
        maxSteps = value;
      } else {
        maxLaunches = value;
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      return unexpectedTaskTreeRunArgument(token, args, json, `unknown option ${arg}`);
    }
    task.push(arg);
  }
  const taskText = task.join(" ").trim();
  if (taskText.length === 0) {
    return missingTaskTreeRunArgument(token, args, json, "/task-tree run requires a task description");
  }
  if (budgetMs !== undefined && !untilDone) {
    return missingTaskTreeRunArgument(token, args, json, "--budget-ms needs --until-done");
  }
  return {
    ok: true,
    mode: "run",
    json,
    task: taskText,
    route,
    ...(waitMs !== undefined ? { waitMs } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(maxLaunches !== undefined ? { maxLaunches } : {}),
    ...(untilDone ? { untilDone: true as const } : {}),
    ...(budgetMs !== undefined ? { budgetMs } : {}),
  };
}

function missingTaskTreeDriveArgument(
  token: string,
  verb: "drive" | "continue",
  args: readonly string[],
  json: boolean,
  detail: string,
): ParsedTaskTreeArgs {
  return {
    ok: false,
    json,
    token,
    reason: "missing-arguments",
    args: [verb, ...args].join(" "),
    detail,
  };
}

function unexpectedTaskTreeDriveArgument(
  token: string,
  verb: "drive" | "continue",
  args: readonly string[],
  json: boolean,
  detail: string,
): ParsedTaskTreeArgs {
  return {
    ok: false,
    json,
    token,
    reason: "unexpected-arguments",
    args: [verb, ...args].join(" "),
    detail,
  };
}

function parseTaskTreeOperatorRunRoute(value: string): TaskTreeOperatorRunRoute | undefined {
  return isTaskTreeRouteChoice(value)
    ? value as TaskTreeOperatorRunRoute
    : undefined;
}

function parseIntegerAtLeast(value: string | undefined, minimum: number): number | undefined {
  if (value === undefined || value.startsWith("--")) {
    return undefined;
  }
  // Strict plain digits: wait accepts zero, while step, launch and budget limits remain positive.
  if (!/^\d+$/.test(value)) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= minimum ? parsed : undefined;
}

function missingTaskTreeRunArgument(
  token: string,
  args: readonly string[],
  json: boolean,
  detail: string,
): ParsedTaskTreeArgs {
  return {
    ok: false,
    json,
    token,
    reason: "missing-arguments",
    args: ["run", ...args].join(" "),
    detail,
  };
}

function unexpectedTaskTreeRunArgument(
  token: string,
  args: readonly string[],
  json: boolean,
  detail: string,
): ParsedTaskTreeArgs {
  return {
    ok: false,
    json,
    token,
    reason: "unexpected-arguments",
    args: ["run", ...args].join(" "),
    detail,
  };
}
