// What Home says while its first read is on its way (STUDIO-10X §6.2 "Loading"): one concern, pure. The words come
// only from what the page has seen, never from how long the read takes. Nothing for the first 300 ms, then two quiet
// skeleton cards; after 2 s one line, chosen by the worker's state as `GET /studio/v1/dev/stream` (and `/info` before
// it) reports it:
//  - a worker is starting or reloading: "Starting the project worker…";
//  - no worker runs (the project did not load, or workers kept exiting): that, with the server's reason;
//  - otherwise (a worker runs, or this server runs its code in-process): the read itself is what Home waits for, so it
//    says only that. A slow read is never put down to a worker the page has not seen starting.

import type { DevState } from "../drift/dev-state.js";

export const SKELETON_AFTER_MS = 300;
export const NOTE_AFTER_MS = 2_000;

export const WORKER_STARTING = "Starting the project worker…";
export const READING_AGENTS = "Reading this project's agents…";

export type LoadingReason = "worker-starting" | "worker-stopped" | "reading";

export interface LoadingView {
  readonly skeleton: boolean;
  /** The one line under the skeleton, with what it is said from; absent before 2 s. */
  readonly note: { readonly reason: LoadingReason; readonly text: string } | undefined;
}

/** Home's loading view after `waited` ms, from the worker state the page holds. */
export function loadingView(dev: Pick<DevState, "reloading" | "problem">, waited: number): LoadingView {
  return { skeleton: waited >= SKELETON_AFTER_MS, note: waited >= NOTE_AFTER_MS ? loadingNote(dev) : undefined };
}

function loadingNote(dev: Pick<DevState, "reloading" | "problem">): { readonly reason: LoadingReason; readonly text: string } {
  if (dev.reloading) return { reason: "worker-starting", text: WORKER_STARTING };
  if (dev.problem !== undefined) return { reason: "worker-stopped", text: `No project worker is running: ${sentence(dev.problem)}` };
  return { reason: "reading", text: READING_AGENTS };
}

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
