import type { JsonObject } from "@omega/core";
import type { TaskTreeReceiptsRequest } from "./types.js";

export function parseTaskTreeReceiptsInput(input: JsonObject): TaskTreeReceiptsRequest {
  const id = typeof input.id === "string" && input.id.trim().length > 0
    ? textStart(input.id.trim(), 160)
    : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    latest: input.latest === true,
  };
}
import { textStart } from "../../society/text-start.js";
