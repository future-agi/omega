import type { DurableRunRecord } from "./runs.js";

// Caller signals are process-local, not file data. Apply at both JSON boundaries
// so old serialized placeholders cannot reach dispatch either. Do not mutate the
// live record or strip application data named "signal" elsewhere in the input.
export function withoutDurableRunSignal(record: DurableRunRecord): DurableRunRecord {
  if (record.input.signal === undefined) return record;
  const { signal: _signal, ...input } = record.input;
  return { ...record, input };
}
