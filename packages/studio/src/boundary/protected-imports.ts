// The worker's private, ticket-checked import route (D2 ProtectedImports) and the D2 Broker view. Assembled only
// with the bootstrap capability; the loader obtains it through protectedImportsFor(capability), never from a
// caller. Every import is preflighted against the live broker's location policy and the ticket's liveness, then
// evaluated through the broker hooks (which re-check location and supply exactly the verified bytes).

import { importAdmittedModule } from "../module-scope.js";
import { SOURCE_FORMATS, StudioBoundaryRefusal } from "./contracts.js";
import type {
  AdmittedLocation, BootstrapBrokerControl, BootstrapCapability, BoundaryCode, BoundaryTicket, Broker, LoadEdge, ModuleNamespace, Phase,
  ProtectedImports, RouteClass, SourceFormat, State, VerifiedSource, WorkerLifecycle
} from "./contracts.js";
import { bindProtectedImports, lifecycleFor, seamHandoff } from "./private-runtime-bridge.js";

const IMPORT_STATES: readonly State[] = Object.freeze(["POLICY_ACTIVE", "PROJECT_LOADING"] as const);
const ROUTES: readonly RouteClass[] = Object.freeze(["runtime", "entry", "companion", "project-core", "transitive", "require"] as const);
const PHASES: readonly Phase[] = Object.freeze(["bootstrap", "project", "cleanup"] as const);

function ownString(edge: object, key: keyof LoadEdge): string | undefined {
  const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(edge, key);
  return descriptor !== undefined && "value" in descriptor && typeof descriptor.value === "string" ? descriptor.value : undefined;
}

/** A frozen copy of own data fields only: no getter, Proxy-free reads of a caller value after liveness passed. */
function copyEdge(edge: LoadEdge, refuse: (code: BoundaryCode, message: string) => never): LoadEdge {
  if (edge === null || typeof edge !== "object") refuse("POLICY_INVALID", "A load edge is required.");
  const generationId: string | undefined = ownString(edge, "generationId");
  const requestId: string | undefined = ownString(edge, "requestId");
  const parentFileUrl: string | undefined = ownString(edge, "parentFileUrl");
  const targetFileUrl: string | undefined = ownString(edge, "targetFileUrl");
  const route: string | undefined = ownString(edge, "route");
  const phase: string | undefined = ownString(edge, "phase");
  const format: string | undefined = ownString(edge, "format");
  if (generationId === undefined || requestId === undefined || parentFileUrl === undefined || targetFileUrl === undefined ||
      route === undefined || !(ROUTES as readonly string[]).includes(route) || phase === undefined || !(PHASES as readonly string[]).includes(phase) ||
      format === undefined || !(SOURCE_FORMATS as readonly string[]).includes(format)) {
    refuse("POLICY_INVALID", "The load edge is incomplete or malformed.");
  }
  const copied: LoadEdge = {
    generationId, requestId, parentFileUrl, targetFileUrl, route: route as RouteClass, phase: phase as Phase, format: format as SourceFormat
  };
  return Object.freeze(copied);
}

function checkedEdge(
  lifecycle: WorkerLifecycle, ticket: BoundaryTicket, edge: LoadEdge, refuse: (code: BoundaryCode, message: string) => never
): LoadEdge {
  lifecycle.assertLive(ticket, IMPORT_STATES);
  const copied: LoadEdge = copyEdge(edge, refuse);
  if (copied.generationId !== lifecycle.view().generationId) refuse("STALE_GENERATION", "The load edge names another worker generation.");
  if (copied.requestId !== lifecycle.ticketRequest(ticket)) refuse("NO_WORKER_AUTHORITY", "The load edge does not belong to this load ticket.");
  if (copied.phase !== "project") refuse("POLICY_INVALID", "Protected project imports run in the project phase only.");
  return copied;
}

/** Creates the worker's one ProtectedImports (after its lifecycle). Refuses a forged capability before anything else. */
export function createProtectedImports(capability: BootstrapCapability): ProtectedImports {
  const { broker }: { readonly broker: BootstrapBrokerControl } = seamHandoff(capability);
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  // Explicitly typed so TypeScript treats a call as never-returning (control-flow narrowing).
  const refuse: (code: BoundaryCode, message: string) => never = (code: BoundaryCode, message: string): never => {
    throw new StudioBoundaryRefusal(code, broker.generationId, broker.phase(), message);
  };
  const imports: ProtectedImports = Object.freeze({
    async importFile(ticket: BoundaryTicket, edge: LoadEdge, giveUp?: Promise<never>): Promise<ModuleNamespace> {
      const copied: LoadEdge = checkedEdge(lifecycle, ticket, edge, refuse);
      const location: AdmittedLocation = broker.locate(copied.targetFileUrl);
      if (location.kind !== "file") refuse("POLICY_INVALID", "Protected project imports load files; builtins are imported by the module itself.");
      lifecycle.checkHookSurface();
      const imported: Promise<ModuleNamespace> = importAdmittedModule(capability, location.canonicalFileUrl);
      return lifecycle.afterAwait(ticket, IMPORT_STATES, giveUp === undefined ? imported : Promise.race([imported, giveUp]));
    },
    callProject<T>(ticket: BoundaryTicket, action: () => T): T {
      return lifecycle.dispatch(ticket, action);
    }
  });
  bindProtectedImports(capability, imports);
  return imports;
}

/** The D2 Broker for this worker: ticket-checked location and exact-source views of the live bootstrap broker. */
export function brokerFor(capability: BootstrapCapability): Broker {
  const { broker }: { readonly broker: BootstrapBrokerControl } = seamHandoff(capability);
  const lifecycle: WorkerLifecycle = lifecycleFor(capability);
  const refuse: (code: BoundaryCode, message: string) => never = (code: BoundaryCode, message: string): never => {
    throw new StudioBoundaryRefusal(code, broker.generationId, broker.phase(), message);
  };
  const view: Broker = Object.freeze({
    verifyResolved(ticket: BoundaryTicket, edge: LoadEdge): AdmittedLocation {
      return broker.locate(checkedEdge(lifecycle, ticket, edge, refuse).targetFileUrl);
    },
    supplySource(ticket: BoundaryTicket, edge: LoadEdge): VerifiedSource {
      const copied: LoadEdge = checkedEdge(lifecycle, ticket, edge, refuse);
      const location: AdmittedLocation = broker.locate(copied.targetFileUrl);
      if (location.kind !== "file") refuse("POLICY_INVALID", "Builtins have no file custody.");
      return broker.readVerified(location.canonicalFinalPath, location.canonicalFileUrl, copied.format);
    }
  });
  return view;
}
