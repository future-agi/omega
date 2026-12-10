/**
 * A {@link BrowserSessionProvider} that DRIVES a real Chromium. The Playwright session provider in
 * `session-provider.ts` only RECORDS what a separate tool already did; this wrapper makes the governed
 * contract real: `navigate`/`act` classify the operation first (flagged domain, unsafe scheme, sensitive
 * act), ask the approver, and only then move the live page - a denied operation never touches it and
 * returns `outcome: "blocked"` with an `approval.required` event, exactly as the conformance suite expects.
 *
 * @module driving-session-provider
 */

import {
  AgentBrowserError,
  BROWSER_INJECTION_ESCALATION_REASON,
  classifyBrowserActRisk,
  classifyBrowserNavigateRisk,
  decideBrowserApproval,
  type BrowserActInput,
  type BrowserActionResult,
  type BrowserApprovalRecord,
  type BrowserGovernanceConfig,
  type BrowserNavigateInput,
  type BrowserNavigation,
  type BrowserNativeDialog
} from "@omega/core";
import { runtimeCalls } from "./denial-callers.js";
import type { OmegaPlaywrightBrowserToolsProvider } from "./index.js";
import type { PlaywrightBrowserSessionProvider } from "./session-provider.js";

export interface DrivingBrowserSessionProviderOptions {
  /** The live Chromium driver. */
  readonly tools: OmegaPlaywrightBrowserToolsProvider;
  /** The recorder that stores events, screenshots and DOM snapshots. */
  readonly recorder: PlaywrightBrowserSessionProvider;
  /** Governance gate. Default: safe scheme required, no approver (every risky operation denied). */
  readonly governance?: BrowserGovernanceConfig;
}

/** Wrap `recorder` so navigate/act drive `tools` behind the governance gate. */
export function createDrivingBrowserSessionProvider(options: DrivingBrowserSessionProviderOptions): PlaywrightBrowserSessionProvider {
  const { tools, recorder } = options;
  const governance = options.governance ?? {};
  // The runtime's own drives carry the runtime marker of the provider they drive; a driver with no scope (a stand-in) runs them unmarked.
  const runtime = <T>(run: () => Promise<T>): Promise<T> => {
    const scope = typeof tools.contentScreenScope === "function" ? tools.contentScreenScope() : undefined;
    return scope === undefined ? run() : runtimeCalls.run(scope, run);
  };

  // The recorder is observational; its session-scoped flags must reach the gate before any drive.
  async function contentEscalationReasons(sessionId: string, url: string | undefined): Promise<string[]> {
    if (url === undefined) return [];
    let host: string;
    try {
      host = new URL(url).host;
    } catch {
      return []; // The navigation classifier retains the invalid-URL / unsafe-scheme reasons.
    }
    const flagged = (await recorder.events(sessionId)).some((event) =>
      event.kind === "content.flagged" && event.data.origin === host);
    return flagged ? [`${BROWSER_INJECTION_ESCALATION_REASON} (${host})`] : [];
  }

  async function gate(
    sessionId: string,
    operation: "navigate" | "act",
    reasons: readonly string[],
    extra: { url?: string; action?: BrowserActInput["action"] }
  ): Promise<{ allowed: boolean; approval: BrowserApprovalRecord; event?: Awaited<ReturnType<typeof recorder.recordApprovalGate>> }> {
    if (reasons.length === 0) return { allowed: true, approval: { required: false, granted: true, reasons: [] } };
    const session = await recorder.getSession(sessionId);
    const decision = await decideBrowserApproval(governance, { sessionId, agentRef: session.agentRef, operation, reasons, ...extra });
    const event = await recorder.recordApprovalGate(sessionId, {
      operation,
      reasons,
      approved: decision.approved,
      ...(extra.url !== undefined ? { url: extra.url } : {}),
      ...(extra.action !== undefined ? { action: extra.action } : {}),
      ...(decision.approver !== undefined ? { approver: decision.approver } : {}),
      ...(decision.reason !== undefined ? { reason: decision.reason } : {})
    });
    const approval: BrowserApprovalRecord = {
      required: true,
      granted: decision.approved,
      reasons: [...reasons],
      ...(decision.approver !== undefined ? { approver: decision.approver } : {}),
      ...(decision.reason !== undefined ? { decisionReason: decision.reason } : {})
    };
    return { allowed: decision.approved, approval, event };
  }

  const navigate = async (sessionId: string, input: BrowserNavigateInput): Promise<BrowserNavigation> => {
    const session = await recorder.getSession(sessionId);
    if (session.status !== "open") throw new AgentBrowserError("session_not_open", `Browser session ${sessionId} is not open.`, { sessionId });
    const risk = classifyBrowserNavigateRisk(input.url, governance);
    const reasons = [...risk.reasons, ...await contentEscalationReasons(sessionId, input.url)];
    const ruled = await gate(sessionId, "navigate", reasons, { url: input.url });
    if (!ruled.allowed && ruled.event !== undefined) {
      return { sessionId, url: input.url, outcome: "blocked", ...(session.currentUrl !== undefined ? { currentUrl: session.currentUrl } : {}), approval: ruled.approval, event: ruled.event };
    }
    // The governed navigate is the runtime's, not the host's: it releases no content hold, and its denial window is the host's, not the agent's.
    const opened = await runtime(() => tools.open({ url: input.url }));
    const recorded = await recorder.recordNavigate(sessionId, input.url, {
      title: opened.title,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(opened.dialog !== undefined ? { dialog: opened.dialog } : {}),
    });
    return { ...recorded, approval: ruled.approval };
  };

  const act = async (sessionId: string, input: BrowserActInput): Promise<BrowserActionResult> => {
    const session = await recorder.getSession(sessionId);
    if (session.status !== "open") throw new AgentBrowserError("session_not_open", `Browser session ${sessionId} is not open.`, { sessionId });
    const risk = classifyBrowserActRisk({ action: input.action, ...(input.sensitive !== undefined ? { sensitive: input.sensitive } : {}) }, governance);
    const reasons = [...risk.reasons, ...await contentEscalationReasons(sessionId, session.currentUrl)];
    const ruled = await gate(sessionId, "act", reasons, { action: input.action, ...(session.currentUrl !== undefined ? { url: session.currentUrl } : {}) });
    if (!ruled.allowed && ruled.event !== undefined) {
      return { sessionId, action: input.action, outcome: "blocked", ...(session.currentUrl !== undefined ? { url: session.currentUrl } : {}), approval: ruled.approval, event: ruled.event };
    }
    let readText: string | undefined;
    let dialog: BrowserNativeDialog | undefined;
    if (input.action === "click") {
      dialog = (await runtime(() => tools.click({ ...(input.selector !== undefined ? { selector: input.selector } : {}) })))?.dialog;
    } else if (input.action === "type") {
      dialog = (await runtime(() => tools.type({ ...(input.selector !== undefined ? { selector: input.selector } : {}), text: input.text ?? "" })))?.dialog;
    } else if (input.action === "scroll") {
      dialog = (await runtime(() => tools.scroll({ ...(input.direction !== undefined ? { direction: input.direction } : {}) })))?.dialog;
    } else {
      readText = await runtime(() => tools.pageText());
    }
    const recorded = await recorder.recordAction(sessionId, input, dialog !== undefined ? { dialog } : {});
    return { ...recorded, approval: ruled.approval, ...(readText !== undefined ? { readText } : {}) };
  };

  // Delegate everything else (screenshot, readDom, close, events, takeover) to the recorder, overriding
  // only the two methods that must DRIVE the page behind the gate.
  return new Proxy(recorder, {
    get(target, prop, receiver) {
      if (prop === "navigate") return navigate;
      if (prop === "act") return act;
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  }) as PlaywrightBrowserSessionProvider;
}
