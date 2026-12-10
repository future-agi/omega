// What Try this call does with settings that worked (STUDIO-10X §6.13, §6.11 rule 13): one concern. Nothing a try
// does is applied to the agent until the person chooses one of two things:
//   Use for new turns      the step's changed settings go into a setting of the agent ("Draft reply as tried"; a new
//                          version when it exists), and that setting is chosen, so every new turn runs with it and the
//                          composer says so (calm rule 11) until As written is chosen again;
//   Rerun from this step   the same setting is written, then the turn runs again from the checkpoint before the step,
//                          with that setting (`fork` with `preset`): every step before it is reused, this step and what
//                          follows run again. Its plan (the server's dry run from that checkpoint, which no setting
//                          changes) is shown before it starts, and the button waits for it.
// Either way the setting written is the setting the turn ran with (the try's starting point says it: its version's
// configuration, {} as written) with only what was tried put on this step's node (`studioTriedSettingConfig`), so a
// rerun runs on the model, temperature and tools the try ran on, and every other node keeps what the turn ran with.
// The checkpoint is the one "Replay from here" uses for the node (fork/ForkActions.tsx): the last one whose next nodes
// include it. A drift refusal is previewed again acknowledging it, and the button then says it runs on the new code.

import { useCallback, useEffect, useState } from "react";
import {
  StudioClientError, studioTriedSettingConfig, type StudioBreakpoints, type StudioCallTrySetting, type StudioForkPlan, type StudioPreset, type StudioPresetAgentOverride
} from "@omega/studio-protocol/client";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { refusalWords } from "../fork/fork-words.js";
import type { PresetControls } from "../presets/usePresets.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import { settingName } from "./try-request.js";

export type RerunPlan =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly plan: StudioForkPlan; readonly checkpointId: string; readonly newCode: boolean }
  | { readonly state: "none"; readonly why: string };

/** The checkpoint a rerun of `nodeId` starts from: the last one whose next nodes include it (as Replay from here). */
export function rerunCheckpoint(run: Pick<RunModel, "checkpoints"> & Partial<RunModel>, nodeId: string): string | undefined {
  const steps = stepCheckpoints(run as RunModel);
  return [...steps].reverse().find((item) => item.nextNodeIds.includes(nodeId))?.id;
}

export interface TrySettings {
  readonly plan: RerunPlan;
  readonly busy: boolean;
  readonly problem: string | undefined;
  /** What was done, in words, once it was ("New turns of Support run with the assistant …"). */
  readonly done: string | undefined;
  useForNewTurns(settings: StudioPresetAgentOverride): void;
  rerun(settings: StudioPresetAgentOverride): void;
}

export function useTrySettings(options: {
  readonly run: RunModel; readonly entryId: string; readonly nodeId: string; readonly stepName: string; readonly agent: string; readonly presets: PresetControls;
  /** The setting the turn ran with (the try's starting point): what the written setting keeps. */
  readonly basis: StudioCallTrySetting;
  readonly openRun: ((runId: string, threadId: string | null) => void) | undefined;
}): TrySettings {
  const { run, entryId, nodeId, stepName, agent, presets, basis, openRun } = options;
  const { connection } = useConnection();
  const savedBreakpoints = useOptionalBreakpoints()?.sendable();
  const breakpointsKey = JSON.stringify(savedBreakpoints ?? null);
  const [plan, setPlan] = useState<RerunPlan>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [done, setDone] = useState<string | undefined>();
  const checkpointId = rerunCheckpoint(run, nodeId);

  useEffect(() => {
    if (checkpointId === undefined) { setPlan({ state: "none", why: `This turn kept no checkpoint before ${stepName}, so it cannot rerun from there.` }); return; }
    let alive = true;
    const bp = JSON.parse(breakpointsKey) as StudioBreakpoints | null;
    const look = (acknowledgeDrift: boolean): Promise<void> => connection.call((api) => api.previewFork(run.runId, { checkpointId, ...(acknowledgeDrift ? { acknowledgeDrift } : {}), ...(bp === null ? {} : { breakpoints: bp }) })).then(
      (answer) => { if (alive) setPlan({ state: "ready", plan: answer.plan, checkpointId, newCode: acknowledgeDrift }); },
      (error: unknown) => {
        if (!alive) return;
        if (!acknowledgeDrift && error instanceof StudioClientError && error.code === "drift_not_acknowledged") { void look(true); return; }
        const words = refusedOnAttempt(error, "run", connection.info) ?? (error instanceof StudioClientError ? refusalWords(error.code, error.message, error.details).text : String(error));
        setPlan({ state: "none", why: words });
      }
    );
    void look(false);
    return () => { alive = false; };
  }, [connection, run.runId, checkpointId, stepName, breakpointsKey]);

  /** Writes the setting the turn ran with plus the step's tried settings (a new version when it exists) and answers it. */
  const write = useCallback(async (settings: StudioPresetAgentOverride): Promise<StudioPreset> => {
    const name = settingName(stepName);
    // The other nodes of this step's agent: a setting gives one agent one value per field.
    const agentId = presets.catalog?.options.agents.find((item) => item.nodeId === nodeId)?.agentId;
    const sameAgent = (presets.catalog?.options.agents ?? []).filter((item) => agentId !== undefined && item.agentId === agentId).map((item) => item.nodeId);
    const config = studioTriedSettingConfig(basis.config, nodeId, settings, sameAgent);
    const over = basis.preset === null ? "" : `, on top of "${basis.preset.name}" v${basis.preset.version}`;
    const note = `From Try this call on ${stepName}${over}`;
    const kept = presets.catalog?.presets.find((preset) => preset.name === name);
    return presets.write((api) => kept === undefined
      ? api.createPreset(entryId, { name, config, note })
      : api.createPresetVersion(kept.id, { config, note }));
  }, [presets, nodeId, stepName, entryId, basis]);

  const fail = (error: unknown) => { setBusy(false); setProblem(stopRefusalOf(error) ?? (error instanceof Error ? error.message : String(error))); };

  const useForNewTurns = useCallback((settings: StudioPresetAgentOverride) => {
    setBusy(true); setProblem(undefined);
    write(settings).then((preset) => {
      presets.choose(preset.id);
      setBusy(false);
      setDone(`New turns of ${agent} run with the agent "${preset.name}" (v${preset.activeVersion}). The composer says so; the agent picker goes back to the graph's own agent.`);
    }, fail);
  }, [write, presets, agent]);

  const rerun = useCallback((settings: StudioPresetAgentOverride) => {
    if (plan.state !== "ready") return;
    setBusy(true); setProblem(undefined);
    const bp = JSON.parse(breakpointsKey) as StudioBreakpoints | null;
    write(settings).then((preset) => connection.call((api) => api.fork(run.runId, {
      checkpointId: plan.checkpointId, preset: { id: preset.id, version: preset.activeVersion },
      reason: `Rerun from ${stepName} with the settings tried`, ...(plan.newCode ? { acknowledgeDrift: true } : {}),
      ...(bp === null ? {} : { breakpoints: bp })
    }, { background: true }))).then((answer) => { setBusy(false); openRun?.(answer.run.id, answer.run.threadId); }, fail);
  }, [plan, write, connection, run.runId, stepName, openRun, breakpointsKey]);

  return { plan, busy, problem, done, useForNewTurns, rerun };
}
