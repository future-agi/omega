import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const TUI_SIM_PROGRAM_DIR = resolve(here, "..");
export const TUI_SIM_REPOSITORY_ROOT = resolve(here, "../../../..");

export function tuiSimulationOutputRoot(env = process.env) {
  const configured = String(env.TUI_SIM_OUTPUT_ROOT ?? "").trim();
  return configured.length > 0
    ? resolve(configured)
    : resolve(TUI_SIM_REPOSITORY_ROOT, ".omega", "experiments", "tui-real-simulation");
}

export function tuiSimulationRunsDir(env = process.env) {
  return resolve(tuiSimulationOutputRoot(env), "runs");
}

export function tuiSimulationWorkspaceDir(env = process.env) {
  return resolve(tuiSimulationOutputRoot(env), "workspaces");
}

export function tuiSimulationArtifactPath(name, env = process.env) {
  return resolve(tuiSimulationOutputRoot(env), name);
}
