// What a person controls a run with, opened once per server: one concern. The interrupt rows and decisions,
// the audit trail of receipts (its own SQLite file beside the dev store, kept by core's audit log store), the
// keys of keyed writes, and the run breakpoints a live run reads. The interrupt rows, keys and breakpoints are
// tables of the dev store itself; nothing here leaves the machine.

import path from "node:path";
import { StudioDeploymentStop } from "../deployment-stop.js";
import { studioTracingProjects } from "../projects/store.js";
import { setupRunBreakpointSchema, StudioLiveBreakpoints } from "../breakpoints/live-breakpoints.js";
import { StudioWriteKeys } from "../idempotency/write-keys.js";
import { StudioReceiptLog } from "../receipts/receipt-log.js";
import { deliverLeftReceipts, STAGED_RECEIPT_SWEEP_MS } from "../receipts/staged-receipts.js";
import { recoverInterruptedRuns } from "../runs/interrupted-recovery.js";
import { StudioToolApprovals } from "../tool-approvals/registry.js";
import type { StudioDevStore } from "../store/dev-store.js";
import { sqliteTransaction } from "../store/sqlite.js";
import { StudioDecisions } from "./decisions.js";
import { setupInterruptSchema } from "./interrupt-store.js";
import { StudioInterrupts } from "./interrupts.js";

const POLL_MS = 500;

export interface StudioControls {
  readonly deploymentStop: StudioDeploymentStop;
  readonly interrupts: StudioInterrupts;
  readonly decisions: StudioDecisions;
  readonly receipts: StudioReceiptLog;
  readonly keys: StudioWriteKeys;
  readonly breakpoints: StudioLiveBreakpoints;
  /** Tool calls waiting inside running attempts for a decision (each is an interrupt of kind `tool`). */
  readonly toolApprovals: StudioToolApprovals;
  /**
   * Marks every run whose owner is gone as interrupted, and withdraws the tool calls nobody waits on any more (theirs
   * among them): what a peer omega dev on the same store left when it was killed. Reads call it before they read.
   */
  recover(): Promise<void>;
  /** Keeps the interrupt rows synced every half second while something watches them. Returns the stop. */
  watch(): () => void;
  /** Stops polling and receipt sweeps, joins issued ticks, and leaves the audit log open. */
  stopBackgroundWork(): Promise<void>;
  close(): void;
}

/** The audit trail's file for a dev store file (`studio.sqlite` gives `studio-audit.sqlite`); in memory for one in memory. */
export function studioAuditLocation(storeLocation: string): string {
  if (storeLocation === ":memory:") return ":memory:";
  return path.join(path.dirname(storeLocation), `${path.basename(storeLocation, path.extname(storeLocation))}-audit.sqlite`);
}

export async function openStudioControls(devStore: StudioDevStore, withholdNotes = false): Promise<StudioControls> {
  const db = devStore.sqlite;
  sqliteTransaction(db, () => {
    setupInterruptSchema(db);
    setupRunBreakpointSchema(db);
  });
  const receipts = await StudioReceiptLog.open(studioAuditLocation(devStore.location), devStore.clock, path.extname(devStore.location), withholdNotes);
  // The controls' own keys carry the receipt log: they deliver the run-deletion outbox (the dev store's keys do not).
  const keys = new StudioWriteKeys(db, devStore.clock, receipts);
  let deploymentStop: StudioDeploymentStop;
  try {
    keys.drainPending("startup");
    deploymentStop = StudioDeploymentStop.open(devStore.location, receipts, devStore.clock);
  } catch (error) { receipts.close(); throw error; }
  // On a run store URL a server that stopped after a keyed write committed and before its receipt was appended left the receipt staged
  // in the run store: this server's trail takes the ones left long enough, when it starts and at every sweep after, so no kept write
  // stays without its receipt. A trail in memory takes none.
  const writeKeys = devStore.runStoreExternal ? devStore.records.writeKeys : undefined;
  let backgroundStopped: Promise<void> | undefined;
  let sweeping: Promise<void> | undefined;
  const sweepReceipts = () => {
    if (writeKeys === undefined || backgroundStopped !== undefined) return;
    return sweeping ??= deliverLeftReceipts(writeKeys, receipts)
      .then(() => undefined, () => { console.warn("Studio write receipt delivery deferred"); })
      .finally(() => { sweeping = undefined; });
  };
  await sweepReceipts();
  const receiptSweep = writeKeys === undefined || !receipts.durable ? undefined : setInterval(() => { void sweepReceipts(); }, STAGED_RECEIPT_SWEEP_MS);
  receiptSweep?.unref();
  // On a run store URL the interrupt rows are the ones every server on the URL shares (Postgres), not this file's.
  const shared = devStore.runStoreExternal ? devStore.records.interrupts : undefined;
  const interrupts = new StudioInterrupts({
    db, runs: devStore.runs, index: devStore.runStore.index, clock: devStore.clock, withholdNotes,
    link: (runId) => {
      const link = devStore.threads.linkOf(runId);
      return { threadId: link?.threadId ?? null, entryId: link?.entryId ?? null };
    },
    ...(shared === undefined ? {} : {
      external: shared,
      linkOf: async (runId: string) => {
        const link = await devStore.records.threads.linkOf(runId);
        return { threadId: link?.threadId ?? null, entryId: link?.entryId ?? null };
      }
    })
  });
  const toolApprovals = new StudioToolApprovals(interrupts, devStore.runStore.index, devStore.clock);
  await toolApprovals.withdrawOrphans(); // What a stopped omega dev left (was the constructor's call).
  const decisions = new StudioDecisions(interrupts, receipts, devStore.clock, toolApprovals);
  let watchers = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let syncing: Promise<void> | undefined;
  const tick = () => {
    if (backgroundStopped !== undefined || syncing !== undefined) return;
    syncing = interrupts.syncAll().catch(() => undefined).finally(() => { syncing = undefined; });
  };
  const stopBackgroundWork = () => {
    if (backgroundStopped !== undefined) return backgroundStopped;
    if (receiptSweep !== undefined) clearInterval(receiptSweep);
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
    return backgroundStopped = Promise.all([sweeping, syncing, toolApprovals.close()]).then(() => undefined);
  };
  const controls: StudioControls = {
    interrupts, decisions, receipts, deploymentStop, keys, breakpoints: new StudioLiveBreakpoints(db), toolApprovals,
    recover: async () => {
      await recoverInterruptedRuns(devStore.runStore.index);
      await toolApprovals.withdrawOrphans();
    },
    watch: () => {
      if (backgroundStopped !== undefined) return () => undefined;
      watchers += 1;
      if (timer === undefined) { timer = setInterval(tick, POLL_MS); timer.unref(); }
      let stopped = false;
      return () => {
        if (stopped) return;
        stopped = true;
        watchers -= 1;
        if (watchers === 0 && timer !== undefined) { clearInterval(timer); timer = undefined; }
      };
    },
    stopBackgroundWork,
    close: () => {
      void stopBackgroundWork();
      void deploymentStop.close();
      receipts.close();
    }
  };
  // Tracing projects deleted more than the restore window ago are removed with their runs' tags as the server starts (projects/store.ts),
  // once the audit trail and the rest of the controls opened; a sweep that fails closes them again.
  try { await studioTracingProjects(devStore).sweep(); } catch (error) { controls.close(); throw error; }
  return controls;
}
