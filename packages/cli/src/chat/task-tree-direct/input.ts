import type { JsonValue } from "@omega/core";
import { parseTaskTreeSocietyInput } from "../task-tree-society-tool.js";
import type { TaskTreeDirectRequest } from "./types.js";

type ParsedDirectInput =
  | { readonly ok: true; readonly request: TaskTreeDirectRequest }
  | { readonly ok: false; readonly error: string };

export function parseTaskTreeDirectInput(rawInput: JsonValue | undefined): ParsedDirectInput {
  const parsed = parseTaskTreeSocietyInput(rawInput);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error.replace("run_task_tree_society", "run_task_tree_direct") };
  }
  return {
    ok: true,
    request: {
      dispatch: parsed.request.dispatch,
      waitMs: parsed.request.waitMs,
      ...(parsed.request.nodeId !== undefined ? { nodeId: parsed.request.nodeId } : {}),
    },
  };
}
