// Omega Agent Harness OS - durable society ledger + live snapshot.
//
// Society state persists through a small store port. The default store keeps the append-only JSONL
// audit trail plus an atomic live snapshot; the SQLite and Postgres stores keep all society ledgers
// and snapshots in a DB. The snapshot is the recovery image used on boot, so queued society work can
// still find roster/assignments after a daemon restart instead of rebooting into an empty scheduler.

import { statSync } from "node:fs";
import {
  createSocietyScheduler,
  type SocietyEvent,
  type SocietyScheduler,
  type SocietySchedulerSnapshot,
} from "../../harness-os-society-scheduler.js";
import { withJsonlLogLock } from "./jsonl-log-lock.js";
import { appendJsonlSync, readJsonSync, readJsonlSync, writeJsonAtomicSync } from "./persistence.js";

/** Durable society persistence port. One implementation may serve many society ids. */
export interface SocietyPersistenceStore {
  loadSnapshot(societyId: string): SocietySchedulerSnapshot | undefined;
  loadLedger(societyId: string): readonly SocietyEvent[];
  listSummaries?(): readonly SocietyPersistenceSummary[];
  persist(societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void;
  close?(): void;
}

/** Durable society ledger summary used for discovery without materializing schedulers. */
export interface SocietyPersistenceSummary {
  readonly id: string;
  readonly events: number;
  readonly lastEventAt?: string;
}

/** Method names on the scheduler that can grow the ledger; a persist-check follows each. */
const LEDGER_GROWING_METHODS: ReadonlySet<string> = new Set([
  "spawn",
  "admit",
  "scaleUp",
  "assign", "reassignUnavailable",
  "acceptAssignment",
  "startAssignment",
  "completeAssignment",
  "recordMessage",
  "fulfillCommitment",
  "detectBreaches",
  "rebalance",
  "pause",
  "setCapacity",
  "resume",
  "remove",
  "scaleDown"
]);

/**
 * Wrap a society scheduler so every new ledger event is appended synchronously and the whole live
 * scheduler snapshot is persisted. Events already persisted (by seq within this session) are not
 * re-appended.
 */
export function createDurableSociety(inner: SocietyScheduler, ledgerPath: string, snapshotPath: string): SocietyScheduler;
export function createDurableSociety(inner: SocietyScheduler, store: SocietyPersistenceStore): SocietyScheduler;
export function createDurableSociety(
  inner: SocietyScheduler,
  ledgerPathOrStore: string | SocietyPersistenceStore,
  snapshotPath?: string,
): SocietyScheduler {
  const store =
    typeof ledgerPathOrStore === "string"
      ? createFileSocietyPersistenceStore(ledgerPathOrStore, requireSnapshotPath(snapshotPath))
      : ledgerPathOrStore;
  const societyId = inner.getSocietyId();
  let lastSeq = maxLedgerSeq(inner.getLedger());
  const persistNew = (): void => {
    const events = lastSeq < 0 ? inner.getLedger() : inner.getLedger(lastSeq);
    store.persist(societyId, events, inner.snapshot());
    const last = events[events.length - 1];
    if (last?.seq !== undefined) {
      lastSeq = last.seq;
    }
  };
  return new Proxy(inner, {
    get(target, prop, receiver): unknown {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") {
        return value;
      }
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      if (typeof prop === "string" && LEDGER_GROWING_METHODS.has(prop)) {
        return (...args: unknown[]): unknown => {
          const out = bound(...args);
          persistNew();
          return out;
        };
      }
      return bound;
    }
  }) as SocietyScheduler;
}

function maxLedgerSeq(events: readonly SocietyEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.seq ?? -1), -1);
}

/** Build a durable society, booting from its live snapshot when present. */
export function loadDurableSociety(options: {
  readonly societyId: string;
  readonly ledgerPath?: string;
  readonly snapshotPath?: string;
  readonly store?: SocietyPersistenceStore;
  readonly nowIso?: () => string;
}): SocietyScheduler {
  const store =
    options.store ??
    createFileSocietyPersistenceStore(
      requirePath(options.ledgerPath, "ledgerPath"),
      requirePath(options.snapshotPath, "snapshotPath"),
    );
  const snapshot = store.loadSnapshot(options.societyId);
  const inner = createSocietyScheduler({
    societyId: options.societyId,
    ...(options.nowIso !== undefined ? { nowIso: options.nowIso } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
  });
  return createDurableSociety(inner, store);
}

/**
 * Read the durable, append-only society audit ledger for one society across all
 * sessions (torn last line tolerated). This is the inspectable history; live scheduler
 * rehydration uses the adjacent atomic snapshot.
 */
export function readSocietyLedger(ledgerPath: string): readonly SocietyEvent[] {
  return readJsonlSync<SocietyEvent>(ledgerPath).records;
}

/** Read one society's durable audit ledger from an injected store. */
export function readSocietyLedgerFromStore(store: SocietyPersistenceStore, societyId: string): readonly SocietyEvent[] {
  return store.loadLedger(societyId);
}

export function summarizeSocietyLedger(events: readonly SocietyEvent[]): SocietyPersistenceSummary | undefined {
  const first = events[0];
  const id = typeof first?.societyId === "string" && first.societyId.length > 0 ? first.societyId : undefined;
  if (id === undefined) {
    return undefined;
  }
  const last = events[events.length - 1];
  const lastEventAt = typeof last?.at === "string" ? last.at : undefined;
  return { id, events: events.length, ...(lastEventAt !== undefined ? { lastEventAt } : {}) };
}

function createFileSocietyPersistenceStore(ledgerPath: string, snapshotPath: string): SocietyPersistenceStore {
  let lastWrittenIno: bigint | undefined;
  let lastWrittenSize: bigint | undefined;
  let lastWrittenMtimeNs: bigint | undefined;

  const snapshotUnchangedSinceOurWrite = (): boolean => {
    if (lastWrittenIno === undefined || lastWrittenSize === undefined || lastWrittenMtimeNs === undefined) {
      return false;
    }
    try {
      const st = statSync(snapshotPath, { bigint: true });
      return st.ino === lastWrittenIno && st.size === lastWrittenSize && st.mtimeNs === lastWrittenMtimeNs;
    } catch {
      return false;
    }
  };

  return {
    loadSnapshot(): SocietySchedulerSnapshot | undefined {
      return readJsonSync<SocietySchedulerSnapshot>(snapshotPath);
    },
    loadLedger(): readonly SocietyEvent[] {
      return readSocietyLedger(ledgerPath);
    },
    listSummaries(): readonly SocietyPersistenceSummary[] {
      const summary = summarizeSocietyLedger(readSocietyLedger(ledgerPath));
      return summary !== undefined ? [summary] : [];
    },
    persist(_societyId: string, events: readonly SocietyEvent[], snapshot: SocietySchedulerSnapshot): void {
      // One writer at a time across processes and across every name of the ledger. The snapshot on disk is
      // the recovery image: a scheduler that lacks one of its events holds stale state, so it is refused and
      // writes nothing, rather than overwriting the newer image (even when its own call added no event).
      withJsonlLogLock(
        ledgerPath,
        (lockPath) => new Error(`Could not lock society ledger ${lockPath} within 30000 ms.`),
        () => {
          if (!snapshotUnchangedSinceOurWrite()) {
            const missing = firstEventMissingFrom(readStoredSnapshot(snapshotPath), snapshot);
            if (missing !== undefined) {
              throw new Error(
                `Society ledger ${ledgerPath} was changed by another scheduler (stale state at seq ${missing}); reopen the society with loadDurableSociety before writing again.`
              );
            }
          }
          for (const event of events) {
            appendJsonlSync(ledgerPath, event, { separateUnterminatedTail: true });
          }
          writeJsonAtomicSync(snapshotPath, snapshot);
          try {
            const st = statSync(snapshotPath, { bigint: true });
            lastWrittenIno = st.ino;
            lastWrittenSize = st.size;
            lastWrittenMtimeNs = st.mtimeNs;
          } catch {
            lastWrittenIno = undefined;
          }
        }
      );
    },
  };
}

/** The snapshot on disk, or `undefined` when there is none or it cannot be read (it is then rewritten, as before). */
function readStoredSnapshot(snapshotPath: string): SocietySchedulerSnapshot | undefined {
  try {
    return readJsonSync<SocietySchedulerSnapshot>(snapshotPath);
  } catch {
    return undefined;
  }
}

/** The seq of the first event of `stored` that `next` does not hold unchanged, or `undefined` when it holds them all. */
function firstEventMissingFrom(stored: SocietySchedulerSnapshot | undefined, next: SocietySchedulerSnapshot): number | undefined {
  const storedLedger = stored !== undefined && Object.hasOwn(stored, "ledger") && Array.isArray(stored.ledger) ? stored.ledger : [];
  const nextBySeq = new Map<number, string>();
  for (const event of next.ledger) {
    if (typeof event.seq === "number") nextBySeq.set(event.seq, JSON.stringify(event));
  }
  for (const event of storedLedger) {
    const seq = event !== null && typeof event === "object" && Object.hasOwn(event, "seq") ? event.seq : undefined;
    if (typeof seq === "number" && nextBySeq.get(seq) !== JSON.stringify(event)) return seq;
  }
  return undefined;
}

function requirePath(value: string | undefined, field: string): string {
  if (value === undefined) {
    throw new Error(`${field} is required when no society persistence store is provided.`);
  }
  return value;
}

function requireSnapshotPath(value: string | undefined): string {
  return requirePath(value, "snapshotPath");
}
