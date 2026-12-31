/** General-purpose certified skill evolution primitives. */
export {
  DEFAULT_CERTIFIED_ALPHA,
  DEFAULT_CERTIFIED_MIXTURE_STAKES,
  OMEGA_CERTIFIED_SELF_IMPROVEMENT_PROTOCOL,
  createCandidatePatchEnvelope,
  evaluateCertifiedHoldoutGate,
  rollbackCandidatePatch,
  runLocalReplayHarness,
  verifyCandidatePatchEnvelope,
  type CandidatePatchEnvelope,
  type CertifiedHoldoutGate,
  type CertifiedHoldoutGateInput,
  type CertifiedHoldoutResult,
  type LocalReplayReport,
  type LocalReplayTask,
} from "../certified-self-improvement.js";
