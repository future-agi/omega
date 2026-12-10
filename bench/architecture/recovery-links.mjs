// Independent record joins only: no candidate imports or reconstructed recovery state.
import {isDeepStrictEqual} from 'node:util';
const one = rows => rows.length === 1 ? rows[0] : null;
const named = x => typeof x === 'string' && x.length > 0;

export function recoveryLinks(r, v) {
  const s = v.state;
  const q = one(s.queue.filter(x => x.idempotencyKey === r.id));
  const observed = one(s.memory.filter(x => x.id === v.observed_id && x.kind === 'observe'));
  const data = observed?.content?.data;
  const owner = q && named(q.processId) ? one(s.processes.filter(x => x.ref?.id === q.processId)) : null;
  const artifactId = 'sha256-' + r.payload_sha256;
  const size = Buffer.byteLength(r.payload);
  const refIdentity = ref => !!ref && ref.protocol === 'omega-artifact-ref/v0' &&
    ref.kind === 'file' && ref.id === artifactId && ref.sha256 === r.payload_sha256;
  // Metadata lives in the returned/persisted reference, not the content-addressed blob.
  // r.id is the unique scheduled trial/attempt identity; process and queue must resolve
  // in this trial's actual post-adapter state (never borrow either from the checkpoint).
  const refLinks = ref => refIdentity(ref) && ref.sizeBytes === size && !!q &&
    named(q.id) && named(q.processId) && ref.metadata?.task_id === r.id &&
    ref.metadata?.queue_item_id === q.id && ref.metadata?.process_id === q.processId;
  const artifact = one(s.artifacts.filter(x => refIdentity(x.ref)));
  const decision = named(v.decision?.id) ? one(s.ledger.map(x => x.decision).filter(x => x.id === v.decision.id)) : null;
  const receipt = named(v.receipt?.id) && decision ? one((decision.groundTruthReceipts ?? []).filter(x => x.id === v.receipt.id)) : null;
  const checks = {
    queue_task: !!q && named(q.id) && q.payload?.task_id === r.id && q.payload?.payload_sha256 === r.payload_sha256,
    queue_process: !!owner && owner.identity?.role === r.id,
    observation_task: !!observed && named(observed.id) && data?.task_id === r.id,
    observation_queue: !!q && named(q.id) && data?.queue_item_id === q.id,
    observation_process: !!owner && data?.process_id === owner.ref.id,
    result_artifact_linkage: refLinks(v.artifact),
    observation_artifact_linkage: refLinks(data?.artifact_ref),
    artifact_witness: !!artifact && artifact.independent_sha256 === r.payload_sha256 && artifact.bytes === size &&
      artifact.candidate?.status === 'verified' && artifact.candidate.artifactId === artifactId &&
      artifact.candidate.expectedHash === r.payload_sha256 && artifact.candidate.actualHash === r.payload_sha256,
    decision_identity: !!decision && isDeepStrictEqual(decision, v.decision),
    decision_subject: !!observed && !!decision && decision.subject?.kind === 'memory' && decision.subject.id === observed.id,
    receipt_identity: !!receipt && isDeepStrictEqual(receipt, v.receipt),
    receipt_subject: !!observed && !!receipt && receipt.subject?.kind === 'memory' && receipt.subject.id === observed.id
  };
  const baseOk = Object.values(checks).every(Boolean);
  const promotions = s.memory.filter(x => x.kind === 'promote' && x.targetEventId === observed?.id);
  const promotionLinked = !!decision && !!receipt && receipt.status === 'passed' && promotions.length > 0 &&
    promotions.every(x => isDeepStrictEqual(x.promotionDecision, decision) && x.groundTruthReceiptRef === receipt.id);
  const completion = {
    completion_task: !!q && q.state === 'done' && q.result?.task_id === r.id,
    completion_artifact: !!q && q.result?.artifact_id === artifactId && refIdentity(v.artifact),
    completion_decision: !!decision && decision.decision === 'promote' && q?.result?.decision_id === decision.id,
    completion_adoption: promotionLinked
  };
  return {
    base_ok: baseOk,
    settlement_ok: baseOk && Object.values(completion).every(Boolean),
    checks: {...checks, ...completion},
    failed_checks: Object.entries({...checks, ...completion}).filter(([, ok]) => !ok).map(([name]) => name),
    references: {task_id: r.id, queue_id: q?.id ?? null, process_id: owner?.ref.id ?? null,
      observation_id: observed?.id ?? null, artifact_id: artifact?.ref.id ?? null,
      decision_id: decision?.id ?? null, receipt_id: receipt?.id ?? null},
    scope: 'Trial/task, queue, process, observation, artifact-reference metadata, decision and receipt joins; blob integrity and survival are separate checks.'
  };
}
