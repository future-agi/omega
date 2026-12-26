import type { JsonObject, JsonValue } from "@omega/core";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";
import type {
  TaskTreeStatusDispatchResolver,
  TaskTreeStatusRequest,
} from "./types.js";

type ParsedStatusInput =
  | { readonly ok: true; readonly request: TaskTreeStatusRequest }
  | { readonly ok: false; readonly error: string };

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: unknown, max = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? textStart(trimmed, max) : undefined;
}

function waitMsField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.min(Math.floor(value), 2000))
    : 0;
}

function receiptIdField(value: unknown): string | undefined {
  return stringField(value, 180);
}

function resolveDispatchInput(
  rawInput: JsonValue | undefined,
  resolveDispatch?: TaskTreeStatusDispatchResolver,
): { readonly ok: true; readonly input: JsonObject } | { readonly ok: false; readonly error: string } {
  const input = isJsonObjectValue(rawInput) ? rawInput : {};
  if (input.dispatch !== undefined) {
    if (!isJsonObjectValue(input.dispatch)) {
      return { ok: false, error: "inspect_task_tree needs a valid dispatch_task_tree tree receipt in `dispatch`." };
    }
    return { ok: true, input };
  }

  const receiptId = receiptIdField(input.receiptId);
  const latest = input.latest === true || receiptId === undefined;
  if (resolveDispatch === undefined) {
    return {
      ok: false,
      error: "inspect_task_tree cannot resolve receiptId/latest because no task-tree receipt registry is attached.",
    };
  }

  const dispatch = resolveDispatch({
    ...(receiptId !== undefined ? { id: receiptId } : {}),
    ...(latest ? { latest: true } : {}),
  });
  if (dispatch === undefined) {
    return {
      ok: false,
      error: receiptId !== undefined
        ? `inspect_task_tree could not find task-tree receipt ${receiptId}.`
        : "inspect_task_tree could not find a latest task-tree receipt.",
    };
  }

  return {
    ok: true,
    input: {
      ...input,
      dispatch,
      ...(latest ? { latest: true } : {}),
    },
  };
}

export function parseTaskTreeStatusInput(
  rawInput: JsonValue | undefined,
  resolveDispatch?: TaskTreeStatusDispatchResolver,
): ParsedStatusInput {
  const resolved = resolveDispatchInput(rawInput, resolveDispatch);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  const dispatch = parseTaskTreeDispatchReceipt(resolved.input.dispatch);
  if (dispatch === undefined) {
    return { ok: false, error: "inspect_task_tree needs a valid dispatch_task_tree tree receipt in `dispatch`." };
  }

  const receiptId = receiptIdField(resolved.input.receiptId);
  const latest = resolved.input.latest === true;
  return {
    ok: true,
    request: {
      dispatch,
      waitMs: waitMsField(resolved.input.waitMs),
      ...(receiptId !== undefined || latest ? {
        selector: {
          ...(receiptId !== undefined ? { receiptId } : {}),
          ...(latest ? { latest: true } : {}),
        },
      } : {}),
    },
  };
}
import { textStart } from "../../society/text-start.js";
