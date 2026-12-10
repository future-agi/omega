import { OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL } from "@omega/core";
import type { OmegaRuntimeAdapterManifest } from "@omega/core";
import type { OmegaWorkflowRuntimeAdapterConformanceGate } from "./index.js";
import { metadataApprovalsGate, type WorkflowRuntimeApprovalCheckRun } from "./metadata-approvals-gate.js";
import {
  PROBE_INVOCATION_ID,
  PROVES_NOTHING,
  probeAnswer,
  probeEvidence,
  sendProbe,
  type ProbeReply
} from "./request-boundary-probe.js";

export type { WorkflowRuntimeApprovalCheckRun } from "./metadata-approvals-gate.js";

/**
 * What the request-boundary checks send. Each check is one request the engine must refuse: a request
 * with no credential, a body that is not declared JSON, a browser origin, a foreign `Host` (DNS
 * rebinding), a body over the cap, and, when the checks resume a run, an approval decision carried in
 * invocation metadata. That last check starts a run of its own that waits at an approval, and passes
 * only when the resume carrying the decision is refused and the same resume without it waits at that
 * approval again.
 */
export interface OmegaWorkflowRuntimeAdapterConformanceRequestBoundaryOptions {
  /**
   * The headers that authenticate a request, such as a provider's `headers`. Every check except the
   * two credential checks sends them, so a refusal is not for a missing credential. Default: the
   * conformance options' `headers`.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** The engine's request body cap in bytes; the oversized check sends one byte more. Default 8 MiB (8388608). */
  readonly maxRequestBytes?: number;
  /** Per request, in milliseconds. Default 10000. */
  readonly timeoutMs?: number;
}

const DEFAULT_PROBE_MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const PROBE_ORIGIN = "https://omega-conformance-probe.invalid";
const PROBE_HOST = "omega-conformance-probe.invalid";

/**
 * The refusal each of the four request checks must get, as Omega's workflow providers answer it: the
 * HTTP status, and the `code` in the answer's JSON body. A bare 4xx does not say which rule refused the
 * request, so another status, another code or no code fails the check.
 */
interface RequestRefusal {
  readonly statusCode: number;
  readonly code: string;
  /** What the request was refused for, as the summary names it. */
  readonly refusedFor: string;
}

const CONTENT_TYPE_REFUSAL: RequestRefusal = { statusCode: 415, code: "content_type_not_json", refusedFor: "its content type" };
const ORIGIN_REFUSAL: RequestRefusal = { statusCode: 403, code: "origin_not_allowed", refusedFor: "its origin" };
const HOST_REFUSAL: RequestRefusal = { statusCode: 421, code: "host_not_allowed", refusedFor: "its Host" };
const BODY_SIZE_REFUSAL: RequestRefusal = { statusCode: 413, code: "body_too_large", refusedFor: "its size" };

/**
 * Run the request-boundary checks against the manifest's endpoints and return one gate per check,
 * plus the control gate: an authenticated status request that must not be refused, without which a
 * refusal proves nothing about the property under test. Each of the four request checks passes only on
 * its own status and `code`; the two credential checks pass on `401` or `403`.
 */
export async function workflowRuntimeRequestBoundaryGates(
  manifest: OmegaRuntimeAdapterManifest,
  options: OmegaWorkflowRuntimeAdapterConformanceRequestBoundaryOptions,
  fallbackHeaders: Readonly<Record<string, string>> | undefined,
  approvalRun?: WorkflowRuntimeApprovalCheckRun
): Promise<OmegaWorkflowRuntimeAdapterConformanceGate[]> {
  const endpoint = manifest.endpoint;
  if (endpoint === undefined) {
    return [{
      id: "request_boundary_control",
      label: "Request Boundary",
      status: "failed",
      summary: `Workflow runtime adapter ${manifest.id} has no invocation endpoint, so its request boundary cannot be checked.`
    }];
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_PROBE_MAX_REQUEST_BYTES;
  const auth = { ...(options.headers ?? fallbackHeaders ?? {}) };
  const json = { "content-type": "application/json", "x-omega-runtime-adapter": manifest.id };
  const packet = (operation: string) => JSON.stringify({
    protocol: OMEGA_RUNTIME_ADAPTER_BRIDGE_PROTOCOL,
    adapterId: manifest.id,
    invocation: {
      id: `${PROBE_INVOCATION_ID}-${operation}`,
      adapterId: manifest.id,
      operation,
      objective: "Omega conformance request-boundary check: this request must be refused."
    }
  });
  const post = (headers: Record<string, string>, body: string) => sendProbe({ url: endpoint, method: "POST", headers, body, timeoutMs, readBody: true });
  const statusUrl = manifest.statusEndpoint?.replace("{invocationId}", encodeURIComponent(PROBE_INVOCATION_ID));
  const gates: OmegaWorkflowRuntimeAdapterConformanceGate[] = [];

  const control = statusUrl === undefined
    ? undefined
    : await sendProbe({ url: statusUrl, method: "GET", headers: { ...json, ...auth }, timeoutMs });
  const controlPassed = control !== undefined && control.statusCode !== undefined && !refusedForTheRequest(control.statusCode) && control.statusCode < 500;
  gates.push(statusUrl === undefined
    ? {
        id: "request_boundary_control",
        label: "Request Boundary Control",
        status: "warning",
        summary: "No status endpoint, so no authenticated control request was sent; a refusal of a check that sends the credential may be for a missing credential."
      }
    : boundaryGate("request_boundary_control", "Request Boundary Control", control!, controlPassed,
        "An authenticated status request for an unknown job was answered, so the credential is accepted, and a refusal of a check that sends it is not for a missing credential.",
        "An authenticated status request was not answered as a request for an unknown job, so a refusal of a check that sends the credential proves nothing: pass the headers that authenticate (`requestBoundary.headers` or `headers`)."));

  // The two credential checks send no credential, so they do not depend on the control: 401 or 403 passes.
  const credentialCheck = async (id: string, label: string, reply: Promise<ProbeReply>, passed: string, failed: string) => {
    const answer = await reply;
    gates.push(boundaryGate(id, label, answer, answer.statusCode === 401 || answer.statusCode === 403, passed, failed));
  };
  // One of the four request checks: it passes only on its own refusal, the exact status and code, and
  // only when the control passed (or there is no status endpoint to send it to).
  const requestCheck = async (
    id: string,
    label: string,
    reply: Promise<ProbeReply>,
    expected: RequestRefusal,
    request: string,
    notRefused: string
  ) => {
    const answer = await reply;
    const code = answerCode(answer);
    const refused = answer.statusCode !== undefined && answer.statusCode >= 400 && answer.statusCode < 500;
    const meaningful = controlPassed || statusUrl === undefined;
    const exact = answer.statusCode === expected.statusCode && code === expected.code;
    const summary = !refused
      ? notRefused
      : !meaningful
        ? PROVES_NOTHING
        : exact
          ? `${request} was refused for ${expected.refusedFor}.`
          : `${request} was refused, but not with ${expected.statusCode} and the code ${expected.code}, so this check cannot tell that it was refused for ${expected.refusedFor}.`;
    gates.push({
      id,
      label,
      status: refused && meaningful && exact ? "passed" : "failed",
      summary: `${summary} Answer: ${codedAnswer(answer, code)}.`,
      metadata: { ...probeEvidence(answer), ...(code !== undefined ? { code } : {}) }
    });
  };

  await credentialCheck("request_boundary_credential", "Invocation Needs Credential",
    post(json, packet("workflow_run")),
    "A job request without the credential was refused.",
    "A job request without the credential was not refused with 401 or 403: any local process, or a web page that knows the port, can start a job.");
  if (statusUrl !== undefined) {
    await credentialCheck("request_boundary_status_credential", "Status Needs Credential",
      sendProbe({ url: statusUrl, method: "GET", headers: json, timeoutMs }),
      "A status request without the credential was refused.",
      "A status request without the credential was not refused with 401 or 403: anyone who can reach the port can read job results.");
  }
  await requestCheck("request_boundary_content_type", "JSON Content Type Only",
    post({ ...json, ...auth, "content-type": "text/plain;charset=UTF-8" }, packet("workflow_run")), CONTENT_TYPE_REFUSAL,
    "A job request sent as text/plain",
    "A job request sent as text/plain was not refused: a web page can send it cross-site without a CORS preflight.");
  await requestCheck("request_boundary_origin", "Foreign Origin Refused",
    post({ ...json, ...auth, origin: PROBE_ORIGIN }, packet("workflow_run")), ORIGIN_REFUSAL,
    "A job request from a browser origin that is not allowed",
    "A job request from a browser origin that is not allowed was not refused.");
  const port = new URL(endpoint).port;
  await requestCheck("request_boundary_host", "Foreign Host Refused",
    post({ ...json, ...auth, host: port === "" ? PROBE_HOST : `${PROBE_HOST}:${port}` }, packet("workflow_run")), HOST_REFUSAL,
    "A job request naming a foreign Host (DNS rebinding)",
    "A job request naming a foreign Host was not refused: a DNS-rebinding page can reach the engine under its own host name.");
  const oversized = packet("workflow_run");
  await requestCheck("request_boundary_body_size", "Body Size Capped",
    post({ ...json, ...auth }, " ".repeat(Math.max(0, maxRequestBytes + 1 - Buffer.byteLength(oversized))) + oversized), BODY_SIZE_REFUSAL,
    `A job request of ${maxRequestBytes + 1} bytes`,
    `A job request of ${maxRequestBytes + 1} bytes was not refused: the engine reads any body whole.`);
  if (approvalRun !== undefined) {
    const approvals = await metadataApprovalsGate(manifest, approvalRun, { ...json, ...auth }, timeoutMs, controlPassed || statusUrl === undefined);
    if (approvals !== undefined) gates.push(approvals);
  }
  return gates;
}

/** The `code` of a JSON answer, as text; a code that is not a string is shown as its JSON. */
function answerCode(reply: ProbeReply): string | undefined {
  const code = reply.body?.code;
  return code === undefined ? undefined : typeof code === "string" ? code : JSON.stringify(code);
}

function codedAnswer(reply: ProbeReply, code: string | undefined): string {
  return reply.statusCode === undefined ? probeAnswer(reply) : `${probeAnswer(reply)}, ${code !== undefined ? `code ${code}` : "no code"}`;
}

function refusedForTheRequest(statusCode: number): boolean {
  return statusCode === 401 || statusCode === 403 || statusCode === 413 || statusCode === 415 || statusCode === 421;
}

function boundaryGate(
  id: string,
  label: string,
  reply: ProbeReply,
  passed: boolean,
  passedSummary: string,
  failedSummary: string
): OmegaWorkflowRuntimeAdapterConformanceGate {
  return {
    id,
    label,
    status: passed ? "passed" : "failed",
    summary: `${passed ? passedSummary : failedSummary} Answer: ${probeAnswer(reply)}.`,
    metadata: probeEvidence(reply)
  };
}

