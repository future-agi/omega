import type { JsonObject } from "@omega/core";
import type { TaskTreeReceiptsRequest } from "./types.js";

export function parseTaskTreeReceiptsInput(input: JsonObject): TaskTreeReceiptsRequest {
  const id = typeof input.id === "string" && input.id.trim().length > 0
    ? input.id.trim().slice(0, 160)
    : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    latest: input.latest === true,
  };
}
