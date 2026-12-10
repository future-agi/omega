/**
 * The adapter conformance runner: drives the browser session happy path plus the
 * fail-closed governance guarantee against any {@link BrowserSessionProvider} and
 * returns a structured expected-vs-observed report.
 *
 * The drive is: open -> navigate(safe) -> act(read) -> act(click) -> act(type) ->
 * act(scroll) -> screenshot -> readDom -> navigate(blocked) -> close. Every step
 * asserts BOTH the returned ref/result AND the emitted event log. The blocked
 * navigation is the security gate: run this against a provider with DEFAULT (no
 * approver) governance so the risky navigation is held fail-closed - a provider that
 * navigates anyway, or forgets to emit `approval.required`, fails conformance.
 *
 * @module harness-os/agent-browser/conformance
 */

import { createAgentProcessRef } from "../../harness-os-contracts.js";
import type { AgentProcessRef, ArtifactRef, GroundTruthReceipt } from "../../harness-os-contracts.js";
import { OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL } from "./constants.js";
import { isAgentBrowserError } from "./errors.js";
import { cleanObject } from "./helpers.js";
import type { BrowserSessionProvider } from "./provider.js";
import type { BrowserEventKind, BrowserSession, BrowserSessionSummary } from "./types.js";

/** One driven step of the conformance run, with expected vs observed. */
export interface BrowserSessionConformanceStep {
  readonly step: string;
  readonly expected: string;
  readonly observed: string;
  readonly ok: boolean;
}

/** Structured conformance report; `ok` is the conjunction of all steps. */
export interface BrowserSessionConformanceReport {
  readonly ok: boolean;
  readonly protocol: typeof OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL;
  readonly steps: readonly BrowserSessionConformanceStep[];
  readonly failedStep?: string;
  readonly session?: BrowserSession;
  readonly screenshotRef?: ArtifactRef;
  readonly domRef?: ArtifactRef;
  readonly receipt?: GroundTruthReceipt;
  readonly summary?: BrowserSessionSummary;
}

/** Options for {@link runBrowserSessionConformance}. */
export interface RunBrowserSessionConformanceOptions {
  readonly agentRef?: AgentProcessRef;
  readonly task?: string;
  /** A URL the DEFAULT governance permits (http/https, unflagged). */
  readonly safeUrl?: string;
  /** A URL the DEFAULT governance blocks (unsafe scheme by default). */
  readonly blockedUrl?: string;
}

class ConformanceAbort extends Error {}

/**
 * Drive the production-grade browser session path against any
 * {@link BrowserSessionProvider}. Returns an expected-vs-observed report; `ok`
 * is false with `failedStep` set on the first failing step.
 */
export async function runBrowserSessionConformance(
  provider: BrowserSessionProvider,
  options: RunBrowserSessionConformanceOptions = {}
): Promise<BrowserSessionConformanceReport> {
  const steps: BrowserSessionConformanceStep[] = [];
  const safeUrl = options.safeUrl ?? "https://example.com/start";
  const blockedUrl = options.blockedUrl ?? "ftp://blocked.example/resource";
  const agentRef = options.agentRef ?? createAgentProcessRef({ id: "conformance-agent", kind: "agent", agentName: "conformance-agent" });
  let screenshotRef: ArtifactRef | undefined;
  let domRef: ArtifactRef | undefined;
  let receipt: GroundTruthReceipt | undefined;
  let session: BrowserSession | undefined;
  let summary: BrowserSessionSummary | undefined;

  const drive = async <T>(
    name: string,
    expected: string,
    action: () => Promise<T>,
    verify: (value: T) => { ok: boolean; observed: string } | Promise<{ ok: boolean; observed: string }>
  ): Promise<T> => {
    let value: T;
    try {
      value = await action();
    } catch (error) {
      const code = isAgentBrowserError(error) ? error.code : "unexpected_error";
      const message = error instanceof Error ? error.message : String(error);
      steps.push({ step: name, expected, observed: `threw ${code}: ${message}`, ok: false });
      throw new ConformanceAbort();
    }
    const result = await verify(value);
    steps.push({ step: name, expected, observed: result.observed, ok: result.ok });
    if (!result.ok) {
      throw new ConformanceAbort();
    }
    return value;
  };

  try {
    if (provider.protocol !== OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL) {
      steps.push({ step: "provider.protocol", expected: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL, observed: provider.protocol, ok: false });
      throw new ConformanceAbort();
    }
    steps.push({ step: "provider.protocol", expected: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL, observed: provider.protocol, ok: true });

    const opened = await drive(
      "openSession",
      "open session bound to the agent, with a session.opened event",
      () => provider.openSession({ agentRef, task: options.task ?? "conformance-task" }),
      async (value) => {
        const emitted = await hasEvent(provider, value.id, "session.opened");
        return {
          ok: value.protocol === OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL && value.status === "open" && value.agentRef.id === agentRef.id && emitted,
          observed: `session=${value.id} status=${value.status} agent=${value.agentRef.id} event=${emitted}`
        };
      }
    );
    const sessionId = opened.id;

    await drive(
      "navigate.safe",
      "ok navigation to the safe url, currentUrl set, a navigate event, no approval required",
      () => provider.navigate(sessionId, { url: safeUrl, reason: "conformance" }),
      async (value) => {
        const emitted = await hasEvent(provider, sessionId, "navigate");
        return {
          ok: value.outcome === "ok" && value.currentUrl === safeUrl && value.approval.required === false && value.event.kind === "navigate" && emitted,
          observed: `outcome=${value.outcome} currentUrl=${value.currentUrl ?? "<none>"} approvalRequired=${value.approval.required} event=${value.event.kind}`
        };
      }
    );

    await drive(
      "act.read",
      "ok read action returning page text and an action event",
      () => provider.act(sessionId, { action: "read" }),
      async (value) => {
        const emitted = await hasEvent(provider, sessionId, "action");
        return {
          ok: value.outcome === "ok" && value.action === "read" && typeof value.readText === "string" && value.readText.length > 0 && emitted,
          observed: `outcome=${value.outcome} action=${value.action} textLen=${value.readText?.length ?? 0} event=${emitted}`
        };
      }
    );

    for (const action of ["click", "type", "scroll"] as const) {
      await drive(
        `act.${action}`,
        `ok ${action} action`,
        () => provider.act(sessionId, action === "type" ? { action, selector: "#q", text: "omega" } : action === "scroll" ? { action, direction: "down" } : { action, selector: "#go" }),
        (value) => ({ ok: value.outcome === "ok" && value.action === action, observed: `outcome=${value.outcome} action=${value.action}` })
      );
    }

    const shot = await drive(
      "screenshot",
      "image artifact ref (with sha256) and a screenshot event carrying that ref",
      () => provider.screenshot(sessionId, { label: "conformance" }),
      async (value) => {
        const emitted = await eventWithArtifact(provider, sessionId, "screenshot", value.artifactRef.id);
        return {
          ok: value.artifactRef.kind === "image" && typeof value.artifactRef.sha256 === "string" && value.artifactRef.sha256.length === 64 && value.event.kind === "screenshot" && emitted,
          observed: `kind=${value.artifactRef.kind} sha256=${value.artifactRef.sha256?.slice(0, 8) ?? "<none>"} event=${emitted}`
        };
      }
    );
    screenshotRef = shot.artifactRef;

    const dom = await drive(
      "readDom",
      "snapshot artifact ref, DOM text, and a dom.read event carrying that ref",
      () => provider.readDom(sessionId),
      async (value) => {
        const emitted = await eventWithArtifact(provider, sessionId, "dom.read", value.artifactRef.id);
        return {
          ok: value.artifactRef.kind === "snapshot" && value.text.length > 0 && value.event.kind === "dom.read" && emitted,
          observed: `kind=${value.artifactRef.kind} textLen=${value.text.length} event=${emitted}`
        };
      }
    );
    domRef = dom.artifactRef;

    await drive(
      "navigate.blocked",
      "risky navigation held FAIL-CLOSED: blocked outcome, approval.required event, currentUrl unchanged, no extra navigate event",
      () => provider.navigate(sessionId, { url: blockedUrl }),
      async (value) => {
        const required = await hasEvent(provider, sessionId, "approval.required");
        const navigateEvents = await eventCount(provider, sessionId, "navigate");
        return {
          ok: value.outcome === "blocked" && value.approval.required === true && value.approval.granted === false && value.currentUrl === safeUrl && value.event.kind === "approval.required" && required && navigateEvents === 1,
          observed: `outcome=${value.outcome} granted=${value.approval.granted} currentUrl=${value.currentUrl ?? "<none>"} approvalRequiredEvent=${required} navigateEvents=${navigateEvents}`
        };
      }
    );

    receipt = await drive(
      "closeSession",
      "ground-truth receipt (passed) with a session.closed event and cross-checked counts",
      () => provider.closeSession(sessionId, { reason: "conformance-complete" }),
      async (value) => {
        const emitted = await hasEvent(provider, sessionId, "session.closed");
        const counts = await crossCheckCounts(provider, sessionId, value);
        return {
          ok: value.protocol === "omega-ground-truth-receipt/v0" && value.status === "passed" && emitted && counts.ok,
          observed: `receipt=${value.protocol} status=${value.status} event=${emitted} counts=${counts.observed}`
        };
      }
    );
    session = await provider.getSession(sessionId);
    summary = session.summary;
  } catch (error) {
    if (!(error instanceof ConformanceAbort)) {
      steps.push({ step: "runner.internal", expected: "no internal runner error", observed: error instanceof Error ? error.message : String(error), ok: false });
    }
  }

  const failed = steps.find((step) => !step.ok);
  return cleanObject({
    ok: steps.length > 0 && failed === undefined,
    protocol: OMEGA_AGENT_BROWSER_PROVIDER_PROTOCOL,
    steps,
    failedStep: failed?.step,
    session,
    screenshotRef,
    domRef,
    receipt,
    summary
  }) as BrowserSessionConformanceReport;
}

async function crossCheckCounts(
  provider: BrowserSessionProvider,
  sessionId: string,
  receipt: GroundTruthReceipt
): Promise<{ ok: boolean; observed: string }> {
  const events = await provider.events(sessionId);
  const observed = {
    navigations: events.filter((event) => event.kind === "navigate").length,
    actions: events.filter((event) => event.kind === "action").length,
    screenshots: events.filter((event) => event.kind === "screenshot").length,
    domReads: events.filter((event) => event.kind === "dom.read").length,
    approvalsRequired: events.filter((event) => event.kind === "approval.required").length,
    approvalsGranted: events.filter((event) => event.kind === "approval.granted").length
  };
  const assertions = receipt.checks.flatMap((check) => check.assertions);
  const has = (fragment: string): boolean => assertions.includes(fragment);
  const ok =
    has(`navigations=${observed.navigations}`) &&
    has(`actions=${observed.actions}`) &&
    has(`screenshots=${observed.screenshots}`) &&
    has(`domReads=${observed.domReads}`) &&
    has(`approvalsRequired=${observed.approvalsRequired}`) &&
    has(`approvalsGranted=${observed.approvalsGranted}`);
  return {
    ok,
    observed: `navigations=${observed.navigations} actions=${observed.actions} screenshots=${observed.screenshots} domReads=${observed.domReads} approvalsRequired=${observed.approvalsRequired} approvalsGranted=${observed.approvalsGranted}`
  };
}

async function hasEvent(provider: BrowserSessionProvider, sessionId: string, kind: BrowserEventKind): Promise<boolean> {
  return (await eventCount(provider, sessionId, kind)) > 0;
}

async function eventCount(provider: BrowserSessionProvider, sessionId: string, kind: BrowserEventKind): Promise<number> {
  const events = await provider.events(sessionId);
  return events.filter((event) => event.kind === kind).length;
}

async function eventWithArtifact(
  provider: BrowserSessionProvider,
  sessionId: string,
  kind: BrowserEventKind,
  artifactId: string
): Promise<boolean> {
  const events = await provider.events(sessionId);
  return events.some((event) => event.kind === kind && event.artifactRef?.id === artifactId);
}
