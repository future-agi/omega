// Local datasets and experiments on the page: one concern. Every view (the node panel's "Add to dataset",
// the run bar's link, the sheet) reads the same dataset list; a write anywhere moves one counter so every
// view reads it again. The experiment this page started last, per entry, is remembered for the run bar,
// which shows how far it is while the page goes on being used.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { StudioClient, StudioDatasetList, StudioExperiment, StudioExperimentSummary } from "@omega/studio-protocol/client";
import { useLoad, type Loaded } from "../app/hooks.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";

/** The abilities a write to the tests goes with (caller-controls.ts): changing a test set's tests, deleting one, running its tests. */
export type DatasetAbility = "datasets:update" | "datasets:delete" | "experiments:create";

/** Why the caller's list refuses `ability`, or null (allowed, or no list: the server decides); read from the connection the view holds. */
export function useDatasetRefusal(ability: DatasetAbility): string | null {
  return refusedReason(useConnection().connection.info, ability);
}

/** A control the list refuses: off, its reason as the title, and marked for the one refused style (datasets.css). */
export function refusedProps(reason: string | null): { disabled?: true; title?: string; "data-refused"?: true } {
  return reason === null ? {} : { disabled: true, title: reason, "data-refused": true };
}

/** How often a running experiment is read again. */
export const EXPERIMENT_POLL_MS = 400;
/** How often the list of test runs is read again while one of them runs. */
export const EXPERIMENT_LIST_POLL_MS = 2_000;

let version = 0;
const started = new Map<string, string>();
const listeners = new Set<() => void>();

function changed(): void {
  version += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every view reads datasets and experiments again (after a row was added or removed, or an experiment started). */
export const datasetsChanged = changed;

/** The counter views reload on. */
export function useDatasetsVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}

/** The dataset list, read again after every write. */
export function useDatasetList(): Loaded<StudioDatasetList> {
  const at = useDatasetsVersion();
  return useLoad(`datasets:${at}`, (api) => api.datasets());
}

/** Remembers the experiment this page started for `entryId` (the run bar follows it). */
export function rememberExperiment(entryId: string, experimentId: string): void {
  started.set(entryId, experimentId);
  changed();
}

export function startedExperiment(entryId: string): string | undefined {
  return started.get(entryId);
}

/** One experiment, read again every EXPERIMENT_POLL_MS while it runs; undefined until read (or with no id). */
export function useExperiment(experimentId: string | undefined): StudioExperiment | undefined {
  const { connection, epoch, gate } = useConnection();
  const [experiment, setExperiment] = useState<StudioExperiment | undefined>();
  const at = useDatasetsVersion();
  const ready = gate.kind === "ready";
  useEffect(() => {
    setExperiment((current) => (current?.id === experimentId ? current : undefined));
    if (!ready || experimentId === undefined) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      connection.call((api) => api.experiment(experimentId)).then((value) => {
        if (!live) return;
        setExperiment(value);
        if (value.status === "running") timer = setTimeout(read, EXPERIMENT_POLL_MS);
      }, () => { if (live) timer = setTimeout(read, EXPERIMENT_POLL_MS * 5); });
    };
    read();
    return () => { live = false; if (timer !== undefined) clearTimeout(timer); };
  }, [connection, epoch, ready, experimentId, at]);
  return experiment;
}

/**
 * This agent's test runs on a set, newest first; undefined until read. Read again after every write, and while one of them runs,
 * so an open list says how far each one is and how it ended. A read that fails keeps what is shown and is tried again.
 */
export function useExperimentList(dataset: string, entryId: string): readonly StudioExperimentSummary[] | undefined {
  const { connection, epoch, gate } = useConnection();
  const [read, setRead] = useState<{ readonly of: string; readonly list: readonly StudioExperimentSummary[] }>();
  const at = useDatasetsVersion();
  const ready = gate.kind === "ready";
  const of = JSON.stringify([dataset, entryId]);
  useEffect(() => {
    if (!ready) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const again = (ms: number) => { timer = setTimeout(load, ms); };
    const load = () => {
      connection.call((api) => api.experiments({ dataset, entry: entryId })).then(({ experiments }) => {
        if (!live) return;
        setRead({ of, list: experiments });
        if (experiments.some((item) => item.status === "running")) again(EXPERIMENT_LIST_POLL_MS);
      }, () => {
        if (!live) return;
        setRead((current) => (current?.of === of ? current : { of, list: [] }));
        again(EXPERIMENT_LIST_POLL_MS * 5);
      });
    };
    load();
    return () => { live = false; if (timer !== undefined) clearTimeout(timer); };
  }, [connection, epoch, ready, dataset, entryId, of, at]);
  return read?.of === of ? read.list : undefined;
}

export interface DatasetWrite {
  readonly problem: string | undefined;
  /** Runs a write, then has every view read datasets again; resolves undefined (and sets `problem`) when it failed. */
  run<T>(call: (api: StudioClient) => Promise<T>): Promise<T | undefined>;
}

/** A write's failure in words: a 403 in the role's voice (caller-may.ts), anything else as the error says. */
export function datasetWriteWords(error: unknown, ability: DatasetAbility, info: Parameters<typeof refusedOnAttempt>[2]): string {
  return refusedOnAttempt(error, ability, info) ?? (error instanceof Error ? error.message : String(error));
}

export function useDatasetWrite(ability: DatasetAbility): DatasetWrite {
  const { connection } = useConnection();
  const [problem, setProblem] = useState<string | undefined>();
  const run = useCallback(async <T,>(call: (api: StudioClient) => Promise<T>): Promise<T | undefined> => {
    setProblem(undefined);
    try { return await connection.call(call); }
    catch (error) { setProblem(datasetWriteWords(error, ability, connection.info)); return undefined; }
    finally { changed(); }
  }, [connection, ability]);
  return { problem, run };
}
