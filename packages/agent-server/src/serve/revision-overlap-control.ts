import type { AdmissionTicketIssue, AdmissionTicketKey, RevisionBarrierClose, StudioDevStore } from "@omega/studio";
import type { RevisionOverlapControl } from "./revision-control.js";

type Store = Pick<StudioDevStore, "revisionLedger">;

/**
 * The overlap controller behind the revision control server's /revision/overlap routes, over the shared Studio store
 * (the file every revision of the deployment opens). `store()` is this boot's writable store: a prepared candidate has none
 * until activation, so every call then throws and the route answers 409 (the host keeps stop/start). Capability and
 * eligibility are Studio's own revisionCorePort (the shapes agreed with the EE adapter); tickets and the
 * barrier are the store's revision ledger; admission is the store's admission row; drained is the runtime's drain predicate.
 */
export function createRevisionOverlapControl(store: () => Store | undefined): RevisionOverlapControl {
  const open = (): Store => {
    const current = store();
    if (current === undefined) throw new Error("This boot holds no writable store");
    return current;
  };
  return {
    capability: async () => open().revisionLedger.revisionCorePort().capability(),
    eligibility: async (deploymentId) => open().revisionLedger.revisionCorePort().eligibility(deploymentId),
    issueTicket: async (request: AdmissionTicketIssue) => open().revisionLedger.issueAdmissionTicket(request),
    cancelTicket: async (request: AdmissionTicketKey) => open().revisionLedger.cancelAdmissionTicket(request),
    closeBarrier: async (request: RevisionBarrierClose) => open().revisionLedger.closeRevisionBarrier(request),
    releaseBarrier: async (request) => open().revisionLedger.releaseRevisionBarrier(request),
    admission: async (deploymentId) => {
      const admission = (await open().revisionLedger.readRevisionEvidence(deploymentId)).admission;
      return admission === null ? { generation: 0, identity: null } : { generation: admission.generation, identity: admission.owner };
    },
    drained: async (deploymentId, runtime) => (await open().revisionLedger.readRevisionDrain(deploymentId, runtime)).complete,
  };
}
