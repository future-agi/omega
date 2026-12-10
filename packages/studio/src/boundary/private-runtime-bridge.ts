// The private authority seam of the protected worker (B2-C-INFOFLOW-001 fix). The bootstrap (worker-main.ts)
// mints one capability object, keeps it in closures and defines a non-configurable process marker whose value
// only CONFIRMS identity (candidate === capability); it never yields the capability. openBootstrapSeam accepts
// the bootstrap handoff once per process, and only when that marker confirms its capability. Every factory that
// assembles loader/import authority takes ONLY the capability and looks its parts up here: a forged capability,
// handoff or port is refused with NO_WORKER_AUTHORITY before any caller-supplied value is read or invoked.
// Outside a bootstrapped worker (the omega CLI, the parent, a library consumer, a test) nothing here can open.

import { PROTECTED_WORKER_MARKER, StudioBoundaryRefusal } from "./contracts.js";
import type {
  BootstrapBrokerControl, BootstrapCapability, BootstrapHandoff, BootstrapPacket, GenerationId, ProtectedImports, WorkerLifecycle
} from "./contracts.js";

interface SeamRecord {
  readonly packet: BootstrapPacket;
  readonly broker: BootstrapBrokerControl;
  lifecycle: WorkerLifecycle | undefined;
  imports: ProtectedImports | undefined;
}

// Captured at module evaluation, which in the worker precedes all user code: a later reassignment of
// globalThis.process by user code cannot hide or fake the marker for this module.
const capturedProcess: NodeJS.Process = process;
const MARKER: symbol = Symbol.for(PROTECTED_WORKER_MARKER);
const records: WeakMap<object, SeamRecord> = new WeakMap<object, SeamRecord>();
let opened: GenerationId | undefined;

function refuse(message: string): never {
  throw new StudioBoundaryRefusal("NO_WORKER_AUTHORITY", opened ?? "unbound", "project", message);
}

function markerConfirm(): ((candidate: unknown) => unknown) | undefined {
  const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(capturedProcess, MARKER);
  if (descriptor === undefined || descriptor.configurable !== false || descriptor.writable !== false ||
      typeof descriptor.value !== "function") return undefined;
  return descriptor.value as (candidate: unknown) => unknown;
}

/** True only in a process whose entry was the protected-worker bootstrap (the marker is non-configurable). */
export function protectedWorkerProcess(): boolean {
  return markerConfirm() !== undefined;
}

/** True once the bootstrap handoff has been accepted in this process. */
export function bootstrapSeamOpened(): boolean {
  return opened !== undefined;
}

/**
 * Public executable helpers (module-scope.ts) call this first: inside the protected worker they carry no
 * authority and refuse before reading any argument. `beforeSeam` lets a helper serve Studio's own runtime
 * graph evaluation, which completes before the seam opens and before any user code runs.
 */
export function refusePublicHelperInWorker(helper: string, beforeSeam: boolean = false): void {
  if (!protectedWorkerProcess()) return;
  if (beforeSeam && opened === undefined) return;
  refuse(`Studio refused ${helper} inside the protected worker: public executable helpers carry no worker authority.`);
}

function ownValue(target: object, key: string): unknown {
  const descriptor: PropertyDescriptor | undefined = Reflect.getOwnPropertyDescriptor(target, key);
  return descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined;
}

/** Accepts the bootstrap handoff exactly once, only in a bootstrapped worker, only with the marker-confirmed capability. */
export function openBootstrapSeam(handoff: BootstrapHandoff): BootstrapCapability {
  // No property of `handoff` is touched before both process-level checks pass.
  const confirm: ((candidate: unknown) => unknown) | undefined = markerConfirm();
  if (confirm === undefined) refuse("This process was not started by the Studio worker bootstrap.");
  if (opened !== undefined) refuse("The Studio worker bootstrap seam is already open.");
  if (handoff === null || typeof handoff !== "object" || !Object.isFrozen(handoff)) refuse("Invalid bootstrap handoff.");
  const capability: unknown = ownValue(handoff, "capability");
  if (capability === null || typeof capability !== "object" || confirm(capability) !== true) refuse("The bootstrap handoff does not carry this process's capability.");
  const packet: unknown = ownValue(handoff, "packet");
  const broker: unknown = ownValue(handoff, "broker");
  if (packet === null || typeof packet !== "object" || !Object.isFrozen(packet) ||
      broker === null || typeof broker !== "object" || !Object.isFrozen(broker) || ownValue(handoff, "hookProfile") !== "freeze") {
    refuse("The bootstrap handoff is incomplete.");
  }
  const record: SeamRecord = { packet: packet as BootstrapPacket, broker: broker as BootstrapBrokerControl, lifecycle: undefined, imports: undefined };
  opened = (broker as BootstrapBrokerControl).generationId;
  records.set(capability, record);
  return capability as BootstrapCapability;
}

function seamRecord(capability: BootstrapCapability): SeamRecord {
  // WeakMap lookup: no trap or accessor of a forged object runs.
  const record: SeamRecord | undefined = records.get(capability as unknown as object);
  if (record === undefined) refuse("Studio refused a worker capability that the bootstrap did not mint.");
  return record;
}

/** Throws NO_WORKER_AUTHORITY unless `capability` is this worker's bootstrap capability. */
export function requireBootstrapCapability(capability: BootstrapCapability): void {
  seamRecord(capability);
}

/** The bootstrap's packet and live broker controls, for the boundary factories only. */
export function seamHandoff(capability: BootstrapCapability): { readonly packet: BootstrapPacket; readonly broker: BootstrapBrokerControl } {
  const record: SeamRecord = seamRecord(capability);
  return Object.freeze({ packet: record.packet, broker: record.broker });
}

/** lifecycle.ts binds the one lifecycle of this worker. */
export function bindLifecycle(capability: BootstrapCapability, lifecycle: WorkerLifecycle): void {
  const record: SeamRecord = seamRecord(capability);
  if (record.lifecycle !== undefined) refuse("The worker lifecycle is already bound.");
  record.lifecycle = lifecycle;
}

/** protected-imports.ts binds the one ProtectedImports of this worker. */
export function bindProtectedImports(capability: BootstrapCapability, imports: ProtectedImports): void {
  const record: SeamRecord = seamRecord(capability);
  if (record.imports !== undefined) refuse("The protected imports are already bound.");
  record.imports = imports;
}

/** SEAM for the loader writer: the worker's real Lifecycle, only for the bootstrap capability. */
export function lifecycleFor(capability: BootstrapCapability): WorkerLifecycle {
  const lifecycle: WorkerLifecycle | undefined = seamRecord(capability).lifecycle;
  if (lifecycle === undefined) refuse("The worker lifecycle is not assembled.");
  return lifecycle;
}

/** SEAM for the loader writer: the worker's real ProtectedImports, only for the bootstrap capability. */
export function protectedImportsFor(capability: BootstrapCapability): ProtectedImports {
  const imports: ProtectedImports | undefined = seamRecord(capability).imports;
  if (imports === undefined) refuse("The protected imports are not assembled.");
  return imports;
}
