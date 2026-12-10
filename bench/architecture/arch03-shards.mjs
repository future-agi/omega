// Immutable ARCH-03 whole-seed-block shard membership and selector contract.
// Partition follows ARCH03-SHARD-PLAN-001: contiguous indices [0,17), [17,34), [34,50).
import { createHash } from 'node:crypto';

export const ARCH03_PLAN_ID = 'ARCH03-SHARD-PLAN-001';
export const ARCH03_PLAN_SHA256 = '3a8dbbcd';

export const ARCH03_SHARDS = Object.freeze({
  S1: Object.freeze({
    id: 'S1',
    logicalJob: 'ARCH-03-S1',
    startIndex: 0,
    endIndexExclusive: 17,
    blockCount: 17,
    scheduledRows: 272,
    laneTimeoutSeconds: 6096,
    orderedScheduleIdsSha256: 'a8e2c9987e9774c0237ef54e710443a14faaa1ea1d2b0316b5a804eb0b177090',
  }),
  S2: Object.freeze({
    id: 'S2',
    logicalJob: 'ARCH-03-S2',
    startIndex: 17,
    endIndexExclusive: 34,
    blockCount: 17,
    scheduledRows: 272,
    laneTimeoutSeconds: 6096,
    orderedScheduleIdsSha256: '515645932f566963777dab4af170b512a53724b73d2af263ddf18cee88943f60',
  }),
  S3: Object.freeze({
    id: 'S3',
    logicalJob: 'ARCH-03-S3',
    startIndex: 34,
    endIndexExclusive: 50,
    blockCount: 16,
    scheduledRows: 256,
    laneTimeoutSeconds: 5808,
    orderedScheduleIdsSha256: 'd42ba26b30405c351486d0d55a71ae09f2e8b11fcb7ab9028880bd6b43a63624',
  }),
});

export const ARCH03_SHARD_JOBS = Object.freeze({
  'ARCH-03-S1': 'S1',
  'ARCH-03-S2': 'S2',
  'ARCH-03-S3': 'S3',
});

export function shardFromJob(job) {
  return Object.hasOwn(ARCH03_SHARD_JOBS, job) ? ARCH03_SHARD_JOBS[job] : null;
}

export function buildFullRestartSchedule(restartFixtures) {
  const boundaries = [...restartFixtures.boundaries, 'no_crash'];
  return restartFixtures.blocks.flatMap((b, order) =>
    boundaries.flatMap((boundary) =>
      b.order.map((arm, position) => ({
        id: `${b.id}-${boundary}-${arm}`,
        block: b.id,
        order,
        position,
        arm,
        boundary,
      })),
    ),
  );
}

export function scheduleIdsDigest(schedule) {
  return createHash('sha256')
    .update(schedule.map((r) => r.id).join('\n') + '\n')
    .digest('hex');
}

export function selectRestartShard(restartFixtures, shardId) {
  if (shardId === undefined || shardId === null || shardId === '') {
    throw new Error('ARCH03_SHARD_REQUIRED');
  }
  if (typeof shardId !== 'string' || !Object.hasOwn(ARCH03_SHARDS, shardId)) {
    throw new Error('ARCH03_SHARD_INVALID');
  }
  const spec = ARCH03_SHARDS[shardId];
  const fullSchedule = buildFullRestartSchedule(restartFixtures);
  const fullScheduleDigest = scheduleIdsDigest(fullSchedule);

  const selectedBlocks = restartFixtures.blocks.slice(spec.startIndex, spec.endIndexExclusive);
  if (selectedBlocks.length !== spec.blockCount) {
    throw new Error('ARCH03_SHARD_BLOCK_COUNT_MISMATCH');
  }
  const selectedIds = new Set(selectedBlocks.map((b) => b.id));
  if (selectedIds.size !== spec.blockCount) {
    throw new Error('ARCH03_SHARD_DUPLICATE_BLOCK_ID');
  }

  // Filter the original full schedule to preserve global order 0..49 and arm position 0..1.
  const schedule = fullSchedule.filter((row) => selectedIds.has(row.block));
  if (schedule.length !== spec.scheduledRows) {
    throw new Error('ARCH03_SHARD_ROW_COUNT_MISMATCH');
  }
  const digest = scheduleIdsDigest(schedule);
  if (digest !== spec.orderedScheduleIdsSha256) {
    throw new Error('ARCH03_SHARD_SCHEDULE_DIGEST_MISMATCH');
  }

  return {
    shardId: spec.id,
    logicalJob: spec.logicalJob,
    planId: ARCH03_PLAN_ID,
    planSha256Prefix: ARCH03_PLAN_SHA256,
    fullScheduleRows: fullSchedule.length,
    fullScheduleIdsSha256: fullScheduleDigest,
    orderedScheduleIdsSha256: digest,
    blockIndices: [spec.startIndex, spec.endIndexExclusive - 1],
    blockIds: selectedBlocks.map((b) => b.id),
    scheduledRows: schedule.length,
    laneTimeoutSeconds: spec.laneTimeoutSeconds,
    schedule,
  };
}
