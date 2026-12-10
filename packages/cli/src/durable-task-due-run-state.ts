import type { DurableRunRecord, JsonObject, OmegaDurableTaskSchedule } from "@omega/core";

/**
 * The state `omega durable-task due-run` keeps between calls: the run store it queues into.
 *
 * A schedule that names no `lastRunAt` (no `--last-run-at`, none in its file) takes the epoch time of the
 * latest run the store holds for it, matched on `durableTaskScheduleId` and `durableTaskId` in the run's
 * metadata, whatever that run's status. So a second check inside one interval finds the epoch it queued
 * and is `not_due`, and the next epoch is named from the last one plus the interval. A schedule that
 * names `lastRunAt` keeps it: the caller who advances it owns the schedule's state.
 *
 * The epoch time is the one the plan named the run's epoch from: `nextRunAt` for an `interval_elapsed`
 * plan, the planning instant otherwise (`never_run`, `forced`).
 */
export function schedulesWithRunStoreState(
  schedules: readonly OmegaDurableTaskSchedule[],
  records: readonly DurableRunRecord[]
): OmegaDurableTaskSchedule[] {
  return schedules.map((schedule) => {
    if (schedule.lastRunAt !== undefined) {
      return schedule;
    }
    const lastRunAt = latestQueuedEpochAt(schedule, records);
    return lastRunAt === undefined ? schedule : { ...schedule, lastRunAt };
  });
}

function latestQueuedEpochAt(schedule: OmegaDurableTaskSchedule, records: readonly DurableRunRecord[]): string | undefined {
  let latest: { readonly at: string; readonly ms: number } | undefined;
  for (const record of records) {
    const metadata = record.metadata;
    if (stringField(metadata, "durableTaskScheduleId") !== schedule.scheduleId || stringField(metadata, "durableTaskId") !== schedule.taskId) {
      continue;
    }
    const at = epochAt(metadata?.durableTaskScheduleDueState);
    const ms = at === undefined ? Number.NaN : Date.parse(at);
    if (at !== undefined && Number.isFinite(ms) && (latest === undefined || ms > latest.ms)) {
      latest = { at, ms };
    }
  }
  return latest?.at;
}

function epochAt(dueState: unknown): string | undefined {
  if (typeof dueState !== "object" || dueState === null || Array.isArray(dueState)) {
    return undefined;
  }
  const state = dueState as JsonObject;
  const nextRunAt = stringField(state, "nextRunAt");
  return stringField(state, "reason") === "interval_elapsed" && nextRunAt !== undefined ? nextRunAt : stringField(state, "now");
}

function stringField(object: JsonObject | undefined, key: string): string | undefined {
  const value = object?.[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
