import type { JsonObject } from "@omega/core";
import type { BackgroundLane, DispatchLimits } from "./types.js";

export function trimDispatchString(value: unknown, max = 4000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? textStart(trimmed, max) : undefined;
}

export function requiredDispatchTask(input: JsonObject): string | undefined {
  return trimDispatchString(input["task"], 12000);
}

export function optionalDispatchString(input: JsonObject, key: string, max = 4000): string | undefined {
  return trimDispatchString(input[key], max);
}

export function optionalDispatchStringArray(input: JsonObject, key: string): readonly string[] | undefined {
  const value = input[key];
  if (!Array.isArray(value)) return undefined;
  const values = value
    .map((item) => trimDispatchString(item, 120))
    .filter((item): item is string => item !== undefined)
    .slice(0, 12);
  return values.length > 0 ? values : undefined;
}

export function boundedDispatchLaunches(value: unknown, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, Math.min(n, 4));
}

export function allowedDispatchAgents(value: unknown): ReadonlySet<BackgroundLane> {
  const out = new Set<BackgroundLane>();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item === "researcher" || item === "coder") {
        out.add(item);
      }
    }
  }
  if (out.size === 0) {
    out.add("researcher");
    out.add("coder");
  }
  return out;
}

export function dispatchLimits(input: JsonObject, defaultMaxLaunches: number | undefined): DispatchLimits {
  return {
    maxLaunches: boundedDispatchLaunches(input["maxLaunches"], defaultMaxLaunches ?? 3),
    allowedAgents: allowedDispatchAgents(input["allowedAgents"]),
  };
}
import { textStart } from "../../society/text-start.js";
