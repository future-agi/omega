import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

export const PROBE_LIFECYCLE_DIAGNOSTIC_KIND =
  "omega-tui-simulation-lifecycle-diagnostic/v0";

const FAILURE_STAGES = new Set(["startup.error", "turn.error"]);

export function probeLifecycleDiagnosticPath(privateProbeDir) {
  if (typeof privateProbeDir !== "string" || !isAbsolute(privateProbeDir)) {
    throw new Error("private probe directory must be absolute");
  }
  return resolve(privateProbeDir, "lifecycle-diagnostic.json");
}

export function readProbeLifecycleDiagnostic(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return undefined;
    }
    const keys = Object.keys(value).sort();
    if (keys.join("\0") !== ["detail", "kind", "stage"].join("\0")) {
      return undefined;
    }
    if (value.kind !== PROBE_LIFECYCLE_DIAGNOSTIC_KIND
      || !FAILURE_STAGES.has(value.stage)
      || typeof value.detail !== "string") {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

export async function settleCaptureAndReadProbeLifecycleDiagnostic(
  path,
  settle,
  capture,
) {
  const settlement = await settle();
  await capture();
  return {
    settlement,
    lifecycleDiagnostic: path === undefined
      ? undefined
      : readProbeLifecycleDiagnostic(path),
  };
}
