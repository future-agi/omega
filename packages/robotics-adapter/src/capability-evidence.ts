import type { JsonObject, OmegaRoboticsTransportDescriptorProjectionInput } from "@omega/core";
import type {
  OmegaRoboticsAdapterBinding,
  OmegaRoboticsAdapterCapabilityFlags,
  OmegaRoboticsAdapterConformanceGate
} from "./index.js";

/** One flag of {@link OmegaRoboticsAdapterCapabilityFlags}. */
export type OmegaRoboticsCapabilityName = keyof OmegaRoboticsAdapterCapabilityFlags;

/** What a robotics conformance probe is asked to show works: one declared capability or one declared protocol. */
export type OmegaRoboticsConformanceProbeTarget =
  | { readonly kind: "capability"; readonly name: OmegaRoboticsCapabilityName }
  | { readonly kind: "protocol"; readonly name: string };

/** What a robotics probe is handed: the item to exercise, the descriptor that declared it, the binding and an abort signal. */
export interface OmegaRoboticsConformanceProbeContext {
  readonly target: OmegaRoboticsConformanceProbeTarget;
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  readonly binding?: OmegaRoboticsAdapterBinding;
  /** Aborted when the probe runs past `probeTimeoutMs`. */
  readonly signal: AbortSignal;
}

/** A robotics probe's answer: only `ok: true` passes its gate. */
export interface OmegaRoboticsConformanceProbeResult {
  /** `true` only when the probe exercised the capability or protocol and saw it work. */
  readonly ok: boolean;
  readonly summary?: string;
  readonly evidence?: JsonObject;
}

/** Executable evidence for one declared capability or protocol: `ok: true` passes its gate; anything else fails it. */
export type OmegaRoboticsConformanceProbe = (
  context: OmegaRoboticsConformanceProbeContext
) => OmegaRoboticsConformanceProbeResult | Promise<OmegaRoboticsConformanceProbeResult>;

/** Robotics probes keyed by capability flag, for `capabilityProbes`. */
export type OmegaRoboticsCapabilityProbes = Readonly<Partial<Record<OmegaRoboticsCapabilityName, OmegaRoboticsConformanceProbe>>>;
/** Robotics probes keyed by protocol (`ros2`, `dds`, ...), for `protocolProbes`. */
export type OmegaRoboticsProtocolProbes = Readonly<Record<string, OmegaRoboticsConformanceProbe>>;

/** Every capability flag, in the order the conformance run reports them. */
export const OMEGA_ROBOTICS_CAPABILITY_NAMES: readonly OmegaRoboticsCapabilityName[] = [
  "sensorStream",
  "actuatorCommand",
  "serviceCall",
  "actionGoal",
  "telemetry",
  "binaryFrames",
  "multimodalInput",
  "multimodalOutput",
  "duplex",
  "interrupt",
  "emergencyStop",
  "orderedDelivery",
  "auth",
  "sandbox",
  "safetyEnvelope",
  "proofReceipt",
  "traceExport"
];

/**
 * The flags whose kind the kit's smoke step also calls (its `sensor_smoke`, `service_smoke`,
 * `action_smoke` and `emergency_stop_smoke` gates). The smoke step is not evidence for them: like every
 * other declared flag, each needs its own probe in `capabilityProbes`, and its unverified gate names the
 * smoke gate that does not count.
 */
const SMOKE_KIND_OF: Readonly<Partial<Record<OmegaRoboticsCapabilityName, string>>> = {
  sensorStream: "sensor_smoke",
  serviceCall: "service_smoke",
  actionGoal: "action_smoke",
  actuatorCommand: "action_smoke",
  emergencyStop: "emergency_stop_smoke"
};

/**
 * Flags whose probe can move or stop the robot. Like the smoke step's action and emergency-stop probes,
 * their probes run only with `smoke: { motion: true }`.
 */
export const OMEGA_ROBOTICS_MOTION_CAPABILITIES: readonly OmegaRoboticsCapabilityName[] = [
  "actuatorCommand",
  "actionGoal",
  "interrupt",
  "emergencyStop"
];

/** How long one robotics probe may run, in milliseconds, before its gate fails, when `probeTimeoutMs` is not set. */
export const DEFAULT_OMEGA_ROBOTICS_CONFORMANCE_PROBE_TIMEOUT_MS = 10_000;

/** What {@link roboticsCapabilityEvidenceGates} reads from a conformance run. */
export interface OmegaRoboticsCapabilityEvidenceInput {
  readonly descriptor: OmegaRoboticsTransportDescriptorProjectionInput;
  readonly binding?: OmegaRoboticsAdapterBinding | undefined;
  readonly capabilityProbes?: OmegaRoboticsCapabilityProbes | undefined;
  readonly protocolProbes?: OmegaRoboticsProtocolProbes | undefined;
  readonly probeTimeoutMs?: number | undefined;
  /**
   * `false` runs no probe at all (as for the smoke step); otherwise a motion flag's probe runs only when
   * `motion` is true, and every other probe runs.
   */
  readonly smoke: false | { readonly motion?: boolean } | undefined;
  /**
   * Builds the run's proof receipt from the report so far; it throwing is a failed `proofReceipt`. This
   * is the one flag the kit checks itself: it tests the kit's receipt conversion, not the provider.
   */
  readonly buildProofReceipt: () => unknown;
}

/**
 * One gate per declared capability (`capability_probe:<name>`) and per declared protocol
 * (`protocol_probe:<name>`). With no probe the gate is `unverified`, which keeps the run from being
 * `passed` and so from being ready; the smoke step's gates are not evidence for any flag. `proofReceipt`
 * without a probe is checked by converting the run's report to a receipt.
 */
export async function roboticsCapabilityEvidenceGates(
  input: OmegaRoboticsCapabilityEvidenceInput
): Promise<OmegaRoboticsAdapterConformanceGate[]> {
  const timeoutMs = typeof input.probeTimeoutMs === "number" && Number.isFinite(input.probeTimeoutMs) && input.probeTimeoutMs > 0
    ? Math.floor(input.probeTimeoutMs)
    : DEFAULT_OMEGA_ROBOTICS_CONFORMANCE_PROBE_TIMEOUT_MS;
  const gates: OmegaRoboticsAdapterConformanceGate[] = [];
  const capabilities = input.descriptor.capabilities as OmegaRoboticsAdapterCapabilityFlags;
  for (const name of OMEGA_ROBOTICS_CAPABILITY_NAMES) {
    if (capabilities[name] !== true) continue;
    const probe = input.capabilityProbes?.[name];
    const held = probe !== undefined ? heldBack(name, input.smoke) : undefined;
    if (held !== undefined) {
      gates.push(notRunGate({ kind: "capability", name }, held));
    } else if (probe !== undefined) {
      gates.push(await probeGate({ kind: "capability", name }, probe, input, timeoutMs));
    } else if (name === "proofReceipt") {
      gates.push(proofReceiptGate(input.buildProofReceipt));
    } else {
      gates.push(unverifiedGate({ kind: "capability", name }));
    }
  }
  for (const name of [...new Set(input.descriptor.protocols ?? [])]) {
    const probe = input.protocolProbes?.[name];
    gates.push(probe === undefined
      ? unverifiedGate({ kind: "protocol", name })
      : input.smoke === false
        ? notRunGate({ kind: "protocol", name }, "smoke: false runs no probe")
        : await probeGate({ kind: "protocol", name }, probe, input, timeoutMs));
  }
  return gates;
}

/** Why a probe that was passed is not run, or `undefined` when it runs. */
function heldBack(name: OmegaRoboticsCapabilityName, smoke: OmegaRoboticsCapabilityEvidenceInput["smoke"]): string | undefined {
  if (smoke === false) return "smoke: false runs no probe";
  if (OMEGA_ROBOTICS_MOTION_CAPABILITIES.includes(name) && smoke?.motion !== true) {
    return "its probe can move the robot, so it runs only with smoke: { motion: true }";
  }
  return undefined;
}

function notRunGate(target: OmegaRoboticsConformanceProbeTarget, why: string): OmegaRoboticsAdapterConformanceGate {
  return {
    id: `${target.kind}_probe:${target.name}`,
    label: `${target.kind === "capability" ? "Capability" : "Protocol"} Probe: ${target.name}`,
    status: "unverified",
    summary: `Declared ${target.kind} ${target.name} is not verified: ${why}.`,
    metadata: { target: target.kind, name: target.name, source: "not_run" }
  };
}

function unverifiedGate(target: OmegaRoboticsConformanceProbeTarget): OmegaRoboticsAdapterConformanceGate {
  const capability = target.kind === "capability";
  const smokeGateId = capability ? SMOKE_KIND_OF[target.name as OmegaRoboticsCapabilityName] : undefined;
  return {
    id: `${target.kind}_probe:${target.name}`,
    label: `${capability ? "Capability" : "Protocol"} Probe: ${target.name}`,
    status: "unverified",
    summary: capability
      ? `Declared capability ${target.name} has no probe, so it is not verified${smokeGateId !== undefined ? ` (${smokeGateId} is not evidence for it)` : ""}. Pass capabilityProbes.${target.name}, or declare ${target.name}: false.`
      : `Declared protocol ${target.name} has no probe, so it is not verified. Pass protocolProbes["${target.name}"], or leave ${target.name} out of protocols.`,
    metadata: { target: target.kind, name: target.name, source: "none" }
  };
}

function proofReceiptGate(buildProofReceipt: () => unknown): OmegaRoboticsAdapterConformanceGate {
  const base = { id: "capability_probe:proofReceipt", label: "Capability Probe: proofReceipt" };
  try {
    buildProofReceipt();
    return {
      ...base,
      status: "passed",
      summary: "Declared capability proofReceipt passed: this run's report converted to a valid omega-evidence-proof/v0 receipt.",
      metadata: { target: "capability", name: "proofReceipt", source: "proof_receipt_conversion" }
    };
  } catch (error) {
    return {
      ...base,
      status: "failed",
      summary: `Declared capability proofReceipt failed: the report did not convert to a proof receipt: ${error instanceof Error ? error.message : String(error)}.`,
      metadata: { target: "capability", name: "proofReceipt", source: "proof_receipt_conversion" }
    };
  }
}

async function probeGate(
  target: OmegaRoboticsConformanceProbeTarget,
  probe: OmegaRoboticsConformanceProbe,
  input: OmegaRoboticsCapabilityEvidenceInput,
  timeoutMs: number
): Promise<OmegaRoboticsAdapterConformanceGate> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();
  let outcome: { readonly ok: boolean; readonly summary?: string; readonly evidence?: JsonObject };
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => probe({
        target,
        descriptor: input.descriptor,
        ...(input.binding !== undefined ? { binding: input.binding } : {}),
        signal: controller.signal
      })),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          controller.abort(new Error(`probe timed out after ${timeoutMs} ms`));
          resolve("timeout");
        }, timeoutMs);
      })
    ]);
    if (result === "timeout") {
      outcome = { ok: false, summary: `the probe did not finish within ${timeoutMs} ms` };
    } else if (result === null || typeof result !== "object" || typeof (result as { ok?: unknown }).ok !== "boolean") {
      outcome = { ok: false, summary: "the probe returned no { ok } result" };
    } else {
      const summary = typeof result.summary === "string" && result.summary.trim() !== "" ? result.summary.trim() : undefined;
      const evidence = result.evidence !== null && typeof result.evidence === "object" && !Array.isArray(result.evidence)
        ? JSON.parse(JSON.stringify(result.evidence)) as JsonObject
        : undefined;
      outcome = { ok: result.ok === true, ...(summary !== undefined ? { summary } : {}), ...(evidence !== undefined ? { evidence } : {}) };
    }
  } catch (error) {
    outcome = { ok: false, summary: `the probe threw: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const word = target.kind === "capability" ? "capability" : "protocol";
  return {
    id: `${word}_probe:${target.name}`,
    label: `${target.kind === "capability" ? "Capability" : "Protocol"} Probe: ${target.name}`,
    status: outcome.ok ? "passed" : "failed",
    summary: outcome.ok
      ? `Declared ${word} ${target.name} passed its probe${outcome.summary !== undefined ? `: ${outcome.summary}` : ""}.`
      : `Declared ${word} ${target.name} failed its probe: ${outcome.summary ?? "the probe returned ok: false"}.`,
    metadata: Object.fromEntries(Object.entries({
      target: target.kind,
      name: target.name,
      source: "probe",
      durationMs: Date.now() - startedAt,
      evidence: outcome.evidence
    }).filter(([, value]) => value !== undefined)) as JsonObject
  };
}
