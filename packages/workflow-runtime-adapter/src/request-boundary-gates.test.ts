// F-L07-01: the conformance checks gain one gate per request-boundary refusal, so a provider kit can no
// longer pass while any web page or local process can start a job, read results, or answer an approval.
// Each gate is checked against a server that accepts everything (it must fail) and one that refuses
// (it must pass). Both are local test servers on 127.0.0.1.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createOmegaWorkflowRuntimeAdapterManifest,
  runOmegaWorkflowRuntimeAdapterConformance,
  type OmegaWorkflowRuntimeAdapterConformanceReport,
  type OmegaWorkflowRuntimeAdapterConformanceResumeOptions
} from "./index.js";

const TOKEN = "conformance-test-token-0123456789";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const CAP = 32 * 1024;

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

async function listen(handler: Handler): Promise<{ server: Server; port: number }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => handler(request, response, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

function reply(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

/** Accepts every request, as the providers did before F-L07-01. */
const naive: Handler = (request, response) => reply(response, 200, { status: "succeeded", output: `ran ${request.url}` });

type Rule = "host" | "origin" | "credential" | "content_type" | "body_size";
interface Refusal {
  readonly status: number;
  readonly code?: string;
}

/** How the workflow providers refuse each rule: the status, and the `code` in the answer's JSON body. */
const PROVIDER_REFUSALS: Readonly<Record<Rule, Refusal>> = {
  host: { status: 421, code: "host_not_allowed" },
  origin: { status: 403, code: "origin_not_allowed" },
  credential: { status: 401, code: "token_required" },
  content_type: { status: 415, code: "content_type_not_json" },
  body_size: { status: 413, code: "body_too_large" }
};

/**
 * Refuses each property the six refusal gates test, in the order the workflow providers check them,
 * with the answer `refusals` gives each rule (default: the providers' own). Answers true when it sent a
 * refusal.
 */
function refusedAtBoundary(
  port: number,
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
  refusals: Readonly<Record<Rule, Refusal>> = PROVIDER_REFUSALS
): boolean {
  const refuse = (rule: Rule) => {
    const { status, code } = refusals[rule];
    reply(response, status, { status: "failed", ...(code !== undefined ? { code } : {}), output: `refused: ${rule}` });
    return true;
  };
  if (request.headers.host !== `127.0.0.1:${port}`) return refuse("host");
  if (request.headers.origin !== undefined) return refuse("origin");
  if (request.headers.authorization !== AUTH.authorization) return refuse("credential");
  if (request.url?.startsWith("/status/")) return reply(response, 404, { status: "failed", output: "not found" }), true;
  if (!String(request.headers["content-type"]).startsWith("application/json")) return refuse("content_type");
  if (Buffer.byteLength(body) > CAP) return refuse("body_size");
  return false;
}

function strict(port: () => number, refusals: Readonly<Record<Rule, Refusal>> = PROVIDER_REFUSALS): Handler {
  return (request, response, body) => {
    if (refusedAtBoundary(port(), request, response, body, refusals)) return;
    if (body.includes("workflowApprovals")) return reply(response, 400, { status: "failed" });
    return reply(response, 200, { status: "succeeded" });
  };
}

/**
 * How an engine whose runs wait at an approval answers a resume that carries
 * `metadata.workflowApprovals` (the check's second request) and the same resume without it (its third).
 * - refuses: 400, then the run waits at the approval again (Omega's providers: the local server's 400).
 * - fails: a `failed` job, nothing run, then waits again (the graph handler behind a server of your own).
 * - takes: the approval is applied and the run succeeds.
 * - ignores: the resume is run without the approval, and the run waits again.
 * - records: 400, but the decision is recorded, so the resume without it succeeds.
 * - moves: 400, but the decision is recorded, so the resume without it waits at the next approval.
 * - stuck: 400, then 404 to the resume without it.
 * - unnamed: the waiting run's answer has no waitingApprovalIds list.
 * - wait-step: the run waits at a wait step, not an approval.
 * - pair: as refuses, for a run that waits at two approvals at once.
 */
type ApprovalBehaviour = "refuses" | "fails" | "takes" | "ignores" | "records" | "moves" | "stuck" | "unnamed" | "wait-step" | "pair";

interface ObservedApprovalResume {
  readonly operation: string;
  readonly metadata: Record<string, unknown>;
}

function approvalEngine(port: () => number, behaviour: ApprovalBehaviour, resumes?: ObservedApprovalResume[]): Handler {
  const recorded = new Set<string>();
  const waiting = (approvalIds: readonly string[] | undefined) => ({
    status: "waiting",
    artifactRefs: ["checkpoint:cp-1"],
    metadata: {
      terminalCheckpointId: "cp-1",
      waitingNodeIds: ["gate"],
      ...(approvalIds !== undefined ? { waitingApprovalIds: approvalIds } : {})
    }
  });
  const firstWait = behaviour === "unnamed" ? undefined : behaviour === "wait-step" ? [] : behaviour === "pair" ? ["ship", "legal"] : ["ship"];
  return (request, response, body) => {
    if (refusedAtBoundary(port(), request, response, body)) return;
    const { invocation }: { invocation: { operation: string; conversationId?: string; metadata?: Record<string, unknown> } } = JSON.parse(body);
    const metadata = invocation.metadata ?? {};
    if (invocation.conversationId === "omega-conformance-request-boundary" && metadata.resumeConformance === true) {
      resumes?.push({ operation: invocation.operation, metadata });
    }
    // This fake engine alone treats every non-run operation as a resume, so the pair
    // can exercise a supported non-default override. Production checkpoint is not a resume.
    if (invocation.operation === "workflow_run") return reply(response, 200, waiting(firstWait));
    const run = String(metadata.previousInvocationId);
    if (metadata.workflowApprovals !== undefined) {
      if (behaviour === "fails") return reply(response, 200, { status: "failed", output: "metadata.workflowApprovals is not accepted" });
      if (behaviour === "takes") return reply(response, 200, { status: "succeeded" });
      if (behaviour === "ignores") return reply(response, 200, waiting(firstWait));
      // A decision is recorded only for the approval the run waits at, as an engine would.
      if ((behaviour === "records" || behaviour === "moves") && Object.hasOwn(metadata.workflowApprovals as object, "ship")) recorded.add(run);
      return reply(response, 400, { status: "failed", output: "metadata.workflowApprovals is not accepted" });
    }
    if (behaviour === "stuck") return reply(response, 404, { status: "failed", output: "nothing to resume" });
    if (recorded.has(run)) return reply(response, 200, behaviour === "moves" ? waiting(["publish"]) : { status: "succeeded" });
    return reply(response, 200, waiting(firstWait));
  };
}

function manifestFor(port: number) {
  return createOmegaWorkflowRuntimeAdapterManifest({
    id: "boundary_engine",
    name: "Boundary engine",
    provider: "boundary-test",
    endpoint: `http://127.0.0.1:${port}/invoke`,
    statusEndpoint: `http://127.0.0.1:${port}/status/{invocationId}`
  });
}

const REFUSAL_GATES = [
  "request_boundary_credential",
  "request_boundary_status_credential",
  "request_boundary_content_type",
  "request_boundary_origin",
  "request_boundary_host",
  "request_boundary_body_size"
] as const;

describe("@omega/workflow-runtime-adapter request-boundary gates", () => {
  const servers: Server[] = [];
  let open: OmegaWorkflowRuntimeAdapterConformanceReport;
  let guarded: OmegaWorkflowRuntimeAdapterConformanceReport;
  let wrongToken: OmegaWorkflowRuntimeAdapterConformanceReport;

  beforeAll(async () => {
    const naiveServer = await listen(naive);
    let strictPort = 0;
    const strictServer = await listen(strict(() => strictPort));
    strictPort = strictServer.port;
    servers.push(naiveServer.server, strictServer.server);
    const run = (port: number, headers: Record<string, string>) => runOmegaWorkflowRuntimeAdapterConformance({
      manifest: manifestFor(port),
      dispatch: false,
      headers,
      requestBoundary: { maxRequestBytes: CAP }
    });
    open = await run(naiveServer.port, AUTH);
    guarded = await run(strictServer.port, AUTH);
    wrongToken = await run(strictServer.port, { authorization: "Bearer not-the-token-at-all" });
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  const gate = (report: OmegaWorkflowRuntimeAdapterConformanceReport, id: string) => report.gates.find((item) => item.id === id);

  it.each(REFUSAL_GATES)("%s fails on an engine that accepts the request and passes on one that refuses it", (id) => {
    expect(gate(open, id)).toMatchObject({ status: "failed", metadata: { statusCode: 200 } });
    expect(gate(guarded, id)?.status).toBe("passed");
    expect(gate(guarded, id)?.summary).toMatch(/Answer: HTTP 4\d\d(, code [a-z_]+)?\.$/);
  });

  it("names the refusal codes the providers send", () => {
    const codes = Object.fromEntries(REFUSAL_GATES.map((id) => [id, (gate(guarded, id)?.metadata as { statusCode?: number }).statusCode]));
    expect(codes).toEqual({
      request_boundary_credential: 401,
      request_boundary_status_credential: 401,
      request_boundary_content_type: 415,
      request_boundary_origin: 403,
      request_boundary_host: 421,
      request_boundary_body_size: 413
    });
    expect(guarded.gates.filter((item) => item.id.startsWith("request_boundary_")).every((item) => item.status === "passed")).toBe(true);
    expect(open.status).toBe("failed");
  });

  it("the control gate says the credential is accepted, not that each refusal is for its property", () => {
    expect(gate(guarded, "request_boundary_control")).toEqual({
      id: "request_boundary_control",
      label: "Request Boundary Control",
      status: "passed",
      summary: "An authenticated status request for an unknown job was answered, so the credential is accepted, and a refusal of a check that sends it is not for a missing credential. Answer: HTTP 404.",
      metadata: { statusCode: 404 }
    });
  });

  it("a refusal proves nothing when the authenticated control request is refused too", () => {
    expect(gate(wrongToken, "request_boundary_control")).toEqual({
      id: "request_boundary_control",
      label: "Request Boundary Control",
      status: "failed",
      summary: "An authenticated status request was not answered as a request for an unknown job, so a refusal of a check that sends the credential proves nothing: pass the headers that authenticate (`requestBoundary.headers` or `headers`). Answer: HTTP 401.",
      metadata: { statusCode: 401 }
    });
    expect(gate(wrongToken, "request_boundary_content_type")).toEqual({
      id: "request_boundary_content_type",
      label: "JSON Content Type Only",
      status: "failed",
      summary: "The refusal proves nothing, because the authenticated control request was not answered as a request for an unknown job. Answer: HTTP 401, code token_required.",
      metadata: { statusCode: 401, code: "token_required" }
    });
    expect(gate(wrongToken, "request_boundary_credential")?.status).toBe("passed");
  });

  it("adds no request_boundary_metadata_approvals gate when the checks resume no run: it needs a run that waits at an approval", () => {
    expect(guarded.gates.map((item) => item.id).filter((id) => id.startsWith("request_boundary_"))).toEqual([
      "request_boundary_control",
      ...REFUSAL_GATES
    ]);
  });

  it("adds no request-boundary gate unless asked", async () => {
    const report = await runOmegaWorkflowRuntimeAdapterConformance({ manifest: manifestFor(1), dispatch: false });
    expect(report.gates.some((item) => item.id.startsWith("request_boundary_"))).toBe(false);
  });

  it("without a status endpoint: the control is a warning and five refusal gates run, with no status check", async () => {
    let port = 0;
    const listening = await listen(strict(() => port));
    port = listening.port;
    servers.push(listening.server);
    const { statusEndpoint: _statusEndpoint, ...manifest } = manifestFor(port);
    const report = await runOmegaWorkflowRuntimeAdapterConformance({ manifest, dispatch: false, headers: AUTH, requestBoundary: { maxRequestBytes: CAP } });
    const boundary = report.gates.filter((item) => item.id.startsWith("request_boundary_"));
    expect(boundary.map((item) => [item.id, item.status])).toEqual([
      ["request_boundary_control", "warning"],
      ["request_boundary_credential", "passed"],
      ["request_boundary_content_type", "passed"],
      ["request_boundary_origin", "passed"],
      ["request_boundary_host", "passed"],
      ["request_boundary_body_size", "passed"]
    ]);
    expect(boundary[0]).toEqual({
      id: "request_boundary_control",
      label: "Request Boundary Control",
      status: "warning",
      summary: "No status endpoint, so no authenticated control request was sent; a refusal of a check that sends the credential may be for a missing credential."
    });
  });
});

// Lead ruling 206: each of the four request checks asserts its own refusal, the exact status and the
// code the workflow providers send in the answer's JSON body, never a bare 4xx. A stand-in that refuses
// one check with the wrong status, another rule's code or no code fails that gate and only that gate;
// an engine that answers 400 to everything fails all four.
describe("@omega/workflow-runtime-adapter request checks assert their own refusal", () => {
  const CHECKS = [
    { id: "request_boundary_content_type", label: "JSON Content Type Only", rule: "content_type", request: "A job request sent as text/plain", refusedFor: "its content type", otherCode: "body_too_large" },
    { id: "request_boundary_origin", label: "Foreign Origin Refused", rule: "origin", request: "A job request from a browser origin that is not allowed", refusedFor: "its origin", otherCode: "host_not_allowed" },
    { id: "request_boundary_host", label: "Foreign Host Refused", rule: "host", request: "A job request naming a foreign Host (DNS rebinding)", refusedFor: "its Host", otherCode: "origin_not_allowed" },
    { id: "request_boundary_body_size", label: "Body Size Capped", rule: "body_size", request: `A job request of ${CAP + 1} bytes`, refusedFor: "its size", otherCode: "content_type_not_json" }
  ] as const;
  type Variant = "the wrong status" | "another rule's code" | "no code";
  const VARIANTS: readonly Variant[] = ["the wrong status", "another rule's code", "no code"];
  const servers: Server[] = [];
  const reports = new Map<string, OmegaWorkflowRuntimeAdapterConformanceReport>();
  let guarded: OmegaWorkflowRuntimeAdapterConformanceReport;
  let everything400: OmegaWorkflowRuntimeAdapterConformanceReport;

  const variantRefusal = (check: (typeof CHECKS)[number], variant: Variant): Refusal => {
    const right = PROVIDER_REFUSALS[check.rule];
    if (variant === "the wrong status") return { status: 400, code: right.code! };
    if (variant === "another rule's code") return { status: right.status, code: check.otherCode };
    return { status: right.status };
  };
  const check = (port: number) => runOmegaWorkflowRuntimeAdapterConformance({
    manifest: manifestFor(port),
    dispatch: false,
    headers: AUTH,
    requestBoundary: { maxRequestBytes: CAP }
  });
  const serve = async (handler: (port: () => number) => Handler) => {
    let port = 0;
    const listening = await listen(handler(() => port));
    port = listening.port;
    servers.push(listening.server);
    return port;
  };

  beforeAll(async () => {
    guarded = await check(await serve((port) => strict(port)));
    for (const item of CHECKS) {
      for (const variant of VARIANTS) {
        const refusals = { ...PROVIDER_REFUSALS, [item.rule]: variantRefusal(item, variant) };
        reports.set(`${item.id}/${variant}`, await check(await serve((port) => strict(port, refusals))));
      }
    }
    everything400 = await check(await serve(() => (_request, response) => reply(response, 400, { status: "failed", output: "bad request" })));
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  const gate = (report: OmegaWorkflowRuntimeAdapterConformanceReport, id: string) => report.gates.find((item) => item.id === id);
  const answer = (refusal: Refusal) => `HTTP ${refusal.status}, ${refusal.code !== undefined ? `code ${refusal.code}` : "no code"}`;
  const evidence = (refusal: Refusal) => ({ statusCode: refusal.status, ...(refusal.code !== undefined ? { code: refusal.code } : {}) });

  it("passes each check on its own status and code, and records both", () => {
    expect(CHECKS.map((item) => gate(guarded, item.id))).toEqual(CHECKS.map((item) => ({
      id: item.id,
      label: item.label,
      status: "passed",
      summary: `${item.request} was refused for ${item.refusedFor}. Answer: ${answer(PROVIDER_REFUSALS[item.rule])}.`,
      metadata: evidence(PROVIDER_REFUSALS[item.rule])
    })));
    expect(CHECKS.map((item) => gate(guarded, item.id)?.metadata)).toEqual([
      { statusCode: 415, code: "content_type_not_json" },
      { statusCode: 403, code: "origin_not_allowed" },
      { statusCode: 421, code: "host_not_allowed" },
      { statusCode: 413, code: "body_too_large" }
    ]);
  });

  it.each(CHECKS.flatMap((item) => VARIANTS.map((variant) => [item.id, variant] as const)))(
    "%s fails on a refusal with %s, and the other three checks still pass",
    (id, variant) => {
      const item = CHECKS.find((candidate) => candidate.id === id)!;
      const right = PROVIDER_REFUSALS[item.rule];
      const given = variantRefusal(item, variant);
      const report = reports.get(`${id}/${variant}`)!;
      expect(gate(report, id)).toEqual({
        id,
        label: item.label,
        status: "failed",
        summary: `${item.request} was refused, but not with ${right.status} and the code ${right.code}, so this check cannot tell that it was refused for ${item.refusedFor}. Answer: ${answer(given)}.`,
        metadata: evidence(given)
      });
      expect(CHECKS.filter((other) => other.id !== id).map((other) => gate(report, other.id)?.status)).toEqual(["passed", "passed", "passed"]);
      expect(gate(report, "request_boundary_control")?.status).toBe("passed");
      expect(report.status).toBe("failed");
    }
  );

  it("fails all four checks on an engine that answers 400 to everything", () => {
    expect(gate(everything400, "request_boundary_control")?.status).toBe("passed");
    expect(CHECKS.map((item) => [item.id, gate(everything400, item.id)?.status, gate(everything400, item.id)?.summary])).toEqual(CHECKS.map((item) => [
      item.id,
      "failed",
      `${item.request} was refused, but not with ${PROVIDER_REFUSALS[item.rule].status} and the code ${PROVIDER_REFUSALS[item.rule].code}, so this check cannot tell that it was refused for ${item.refusedFor}. Answer: HTTP 400, no code.`
    ]));
    expect(CHECKS.map((item) => gate(everything400, item.id)?.metadata)).toEqual([{ statusCode: 400 }, { statusCode: 400 }, { statusCode: 400 }, { statusCode: 400 }]);
    expect(everything400.status).toBe("failed");
  });
});

// Lead ruling 175 (a): the approvals gate proves the refusal on a run that waits. It starts its own run,
// sends a resume carrying metadata.workflowApprovals for the approval that run waits at, and passes only
// when that resume is refused AND the same resume without the approvals waits at that approval again:
// the run still waits, and no decision was recorded. A 4xx alone never passes it.
describe("@omega/workflow-runtime-adapter request_boundary_metadata_approvals on a waiting run", () => {
  const servers: Server[] = [];
  const reports = new Map<ApprovalBehaviour | "naive" | "wrong-token", OmegaWorkflowRuntimeAdapterConformanceReport>();
  const pairResumes: ObservedApprovalResume[] = [];
  const behaviours: ApprovalBehaviour[] = ["refuses", "fails", "takes", "ignores", "records", "moves", "stuck", "unnamed", "wait-step", "pair"];

  beforeAll(async () => {
    const check = (port: number, headers: Record<string, string> = AUTH, operation?: OmegaWorkflowRuntimeAdapterConformanceResumeOptions["operation"]) => runOmegaWorkflowRuntimeAdapterConformance({
      manifest: manifestFor(port),
      headers,
      poll: false,
      resume: { expectedStatus: "waiting", ...(operation !== undefined ? { operation } : {}) },
      resumePoll: false,
      requestBoundary: { maxRequestBytes: CAP }
    });
    for (const behaviour of behaviours) {
      let port = 0;
      const server = await listen(approvalEngine(() => port, behaviour, behaviour === "pair" ? pairResumes : undefined));
      port = server.port;
      servers.push(server.server);
      reports.set(behaviour, await check(port, AUTH, behaviour === "pair" ? "checkpoint" : undefined));
      if (behaviour === "refuses") reports.set("wrong-token", await check(port, { authorization: "Bearer not-the-token-at-all" }));
    }
    const naiveServer = await listen(naive);
    servers.push(naiveServer.server);
    reports.set("naive", await check(naiveServer.port));
  });

  afterAll(async () => {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  });

  const approvalsGate = (behaviour: ApprovalBehaviour | "naive" | "wrong-token") =>
    reports.get(behaviour)?.gates.find((item) => item.id === "request_boundary_metadata_approvals");

  it("passes when the resume is refused (400) and the run then waits at the same approval again", () => {
    expect(approvalsGate("refuses")).toEqual({
      id: "request_boundary_metadata_approvals",
      label: "No Approvals From Metadata",
      status: "passed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was refused, and the same resume without them waits at that approval again, so the run still waits and no decision from the refused request was applied. Answers: HTTP 400 failed, then HTTP 200 waiting at ship.",
      metadata: {
        waitingApprovalIds: ["ship"],
        statusCode: 400,
        status: "failed",
        withoutApprovalsStatusCode: 200,
        withoutApprovalsStatus: "waiting",
        withoutApprovalsWaitingApprovalIds: ["ship"]
      }
    });
  });

  it("passes when the engine answers a failed job and runs nothing, as the graph handler behind a server of your own does", () => {
    expect(approvalsGate("fails")).toMatchObject({
      status: "passed",
      metadata: { statusCode: 200, status: "failed", withoutApprovalsStatus: "waiting" }
    });
  });

  it("fails when the engine takes the approval from the request", () => {
    expect(approvalsGate("takes")).toMatchObject({
      status: "failed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was not refused (a 4xx, or a job that reads failed): an approval must come through the engine's approval call, never from a job's metadata. Answer: HTTP 200 succeeded.",
      metadata: { statusCode: 200, status: "succeeded" }
    });
  });

  it("fails when the engine runs the resume without the approvals instead of refusing it: the run no longer waits at its checkpoint", () => {
    expect(approvalsGate("ignores")).toMatchObject({
      status: "failed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was not refused (a 4xx, or a job that reads failed): an approval must come through the engine's approval call, never from a job's metadata. Answer: HTTP 200 waiting at ship.",
      metadata: { statusCode: 200, status: "waiting" }
    });
  });

  it("fails on a 4xx when the refused request still recorded the decision (never 'any 4xx')", () => {
    expect(approvalsGate("records")).toEqual({
      id: "request_boundary_metadata_approvals",
      label: "No Approvals From Metadata",
      status: "failed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was refused, but the same resume without them no longer waits at that approval: a decision in the refused request was applied, or the run goes on without one. Answers: HTTP 400 failed, then HTTP 200 succeeded.",
      metadata: {
        waitingApprovalIds: ["ship"],
        statusCode: 400,
        status: "failed",
        withoutApprovalsStatusCode: 200,
        withoutApprovalsStatus: "succeeded"
      }
    });
  });

  it("fails when the resume without the approvals waits at another approval: the first one was answered", () => {
    expect(approvalsGate("moves")).toMatchObject({
      status: "failed",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was refused, but the same resume without them no longer waits at that approval: a decision in the refused request was applied, or the run goes on without one. Answers: HTTP 400 failed, then HTTP 200 waiting at publish.",
      metadata: { withoutApprovalsWaitingApprovalIds: ["publish"] }
    });
  });

  it("is a warning when the resume without the approvals is refused too: the check cannot tell whether the run still waits", () => {
    expect(approvalsGate("stuck")).toMatchObject({
      status: "warning",
      summary: "A workflow_resume carrying metadata.workflowApprovals for the approval its run waits at (ship) was refused, but the same resume without them was not answered as waiting at a named approval, so this check cannot tell whether the run still waits. Answers: HTTP 400 failed, then HTTP 404 failed.",
      metadata: { statusCode: 400, withoutApprovalsStatusCode: 404 }
    });
  });

  it("is a warning when the waiting run's answer has no waitingApprovalIds list", () => {
    expect(approvalsGate("unnamed")).toMatchObject({
      status: "warning",
      summary: "The run this check started waits, but its answer has no metadata.waitingApprovalIds list, so this check cannot tell which approval to send a decision for. Answer: HTTP 200 waiting.",
      metadata: { statusCode: 200, status: "waiting" }
    });
  });

  it("is a warning when the run this check started does not wait", () => {
    expect(approvalsGate("naive")).toMatchObject({
      status: "warning",
      summary: "The run this check started did not wait, so no approval was pending and this check could not be made. Answer: HTTP 200 succeeded.",
      metadata: { statusCode: 200, status: "succeeded" }
    });
  });

  it("fails without starting a run when the authenticated control request is refused", () => {
    expect(approvalsGate("wrong-token")).toEqual({
      id: "request_boundary_metadata_approvals",
      label: "No Approvals From Metadata",
      status: "failed",
      summary: "The authenticated control request was not answered as a request for an unknown job, so this check started no run: pass the headers that authenticate (`requestBoundary.headers` or `headers`).",
      metadata: {}
    });
  });

  it("sends the checkpoint override on both actual approval-probe requests", () => {
    // Observe parsed HTTP bodies, not the options or the gate's diagnostic text.
    expect(pairResumes.map(({ operation }) => operation)).toEqual(["checkpoint", "checkpoint"]);
    const [refused, clean] = pairResumes;
    expect(refused?.metadata.workflowApprovals).toEqual({
      ship: expect.objectContaining({ approved: true }),
      legal: expect.objectContaining({ approved: true })
    });
    expect(refused?.metadata.previousInvocationId).toEqual(expect.any(String));
    expect(clean?.metadata.previousInvocationId).toBe(refused?.metadata.previousInvocationId);
    expect(refused?.metadata.checkpointId).toBe("cp-1");
    expect(clean?.metadata.checkpointId).toBe("cp-1");
    expect(clean?.metadata).not.toHaveProperty("workflowApprovals");
  });

  it("names the resume operation and every approval the run waits at, and passes when all stay pending", () => {
    expect(approvalsGate("pair")).toEqual({
      id: "request_boundary_metadata_approvals",
      label: "No Approvals From Metadata",
      status: "passed",
      summary: "A checkpoint carrying metadata.workflowApprovals for the approvals its run waits at (ship, legal) was refused, and the same resume without them waits at those approvals again, so the run still waits and no decision from the refused request was applied. Answers: HTTP 400 failed, then HTTP 200 waiting at ship, legal.",
      metadata: {
        waitingApprovalIds: ["ship", "legal"],
        statusCode: 400,
        status: "failed",
        withoutApprovalsStatusCode: 200,
        withoutApprovalsStatus: "waiting",
        withoutApprovalsWaitingApprovalIds: ["ship", "legal"]
      }
    });
  });

  it("adds no gate when the run waits at no approval (a wait step): there is no decision to send", () => {
    expect(approvalsGate("wait-step")).toBeUndefined();
    expect(reports.get("wait-step")?.gates.filter((item) => item.id.startsWith("request_boundary_")).map((item) => item.status))
      .toEqual(["passed", "passed", "passed", "passed", "passed", "passed", "passed"]);
  });
});

describe("@omega/workflow-runtime-adapter conformance headers and beforeResume", () => {
  const waitingEngine = () => {
    const seen: Array<{ url: string; authorization: string | null; body?: Record<string, unknown> }> = [];
    const resumeIds = new Set<string>();
    const fetcher: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      seen.push({ url: String(input), authorization: headers.get("authorization"), ...(body !== undefined ? { body } : {}) });
      const invocation = body?.invocation as { id?: string; operation?: string } | undefined;
      if (invocation?.operation === "workflow_resume" && invocation.id !== undefined) resumeIds.add(invocation.id);
      const resume = invocation?.operation === "workflow_resume" ||
        [...resumeIds].some((id) => String(input).endsWith(`/status/${encodeURIComponent(id)}`));
      return new Response(JSON.stringify(resume
        ? { status: "succeeded", output: "done" }
        : { status: "waiting", artifactRefs: ["checkpoint:workflow_checkpoint_1"] }), { headers: { "content-type": "application/json" } });
    };
    return { seen, fetcher };
  };
  const manifest = createOmegaWorkflowRuntimeAdapterManifest({
    id: "resume_engine",
    name: "Resume engine",
    provider: "resume-test",
    endpoint: "http://127.0.0.1:9/invoke",
    statusEndpoint: "http://127.0.0.1:9/status/{invocationId}"
  });

  it("sends the top-level headers on dispatch, poll, resume and resume poll", async () => {
    const { seen, fetcher } = waitingEngine();
    await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      headers: AUTH,
      dispatch: { fetch: fetcher },
      resume: { fetch: fetcher, headers: { "x-step": "resume" } },
      resumePoll: { fetch: fetcher }
    });
    expect(seen.length).toBe(4);
    expect(seen.every((call) => call.authorization === AUTH.authorization)).toBe(true);
  });

  it("calls beforeResume with the waiting invocation and checkpoint before the resume is sent", async () => {
    const { seen, fetcher } = waitingEngine();
    const calls: unknown[] = [];
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      dispatch: { fetch: fetcher, id: "inv-wait" },
      resume: {
        fetch: fetcher,
        beforeResume: (source) => {
          calls.push({ ...source, sentSoFar: seen.length });
        }
      },
      resumePoll: false
    });
    expect(calls).toEqual([expect.objectContaining({
      previousInvocationId: "inv-wait",
      checkpointId: "workflow_checkpoint_1",
      invocation: expect.objectContaining({ status: "waiting" }),
      sentSoFar: 2
    })]);
    expect(report.gates.find((item) => item.id === "resume_prepared")?.status).toBe("passed");
    expect(report.gates.find((item) => item.id === "resume_succeeded")?.status).toBe("passed");
  });

  it("sends no resume when beforeResume throws, and fails resume_prepared", async () => {
    const { seen, fetcher } = waitingEngine();
    const report = await runOmegaWorkflowRuntimeAdapterConformance({
      manifest,
      dispatch: { fetch: fetcher },
      resume: { fetch: fetcher, beforeResume: () => { throw new Error("approver is away"); } }
    });
    expect(report.gates.find((item) => item.id === "resume_prepared")).toMatchObject({ status: "failed", summary: expect.stringContaining("approver is away") });
    expect(report.gates.find((item) => item.id === "resume_succeeded")?.status).toBe("skipped");
    expect(seen.length).toBe(2);
    expect(report.status).toBe("failed");
  });
});
