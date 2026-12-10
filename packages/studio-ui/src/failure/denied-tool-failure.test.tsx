// A turn that failed because the provider ran a tool the agent denies (Core's OMEGA_DENIED_TOOL_UNAVAILABLE, the response
// showed it): the failure card names the next step, shows no gateway block for a run that did not go through the one-key
// gateway, and the model call that was made is counted and can be opened (calls/CallsTab.tsx ModelDetails).
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioModelCall, StudioRunView } from "@omega/studio-protocol/client";
import { ModelDetails } from "../calls/CallsTab.js";
import { failureCause } from "./failure-cause.js";
import { FailureCard } from "./FailureCard.js";

const read = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => ({ connection: { api: { streamRun: vi.fn() } } }) }));
vi.mock("../drift/DevEvents.js", () => ({ useDevState: () => ({ generation: 0 }) }));
vi.mock("../add-model/useEntryModel.js", () => ({ useEntryModel: () => undefined }));
vi.mock("../add-model/useModelGate.js", () => ({ useModelGateContext: () => ({}) }));
vi.mock("../gateway-evidence/useGatewayEvidence.js", () => ({ useGatewayEvidence: () => ({ failed: false, rows: read.rows }) }));
beforeEach(() => { read.rows = []; });

const SEARCHED = "Agent no-search denies web_search, but provider anthropic:claude-sonnet-4-6 searched anyway (its response shows a web search). The run stops.";
const FETCHED = "Agent no-fetch denies web_fetch, but provider anthropic:claude-sonnet-4-6 fetched a page anyway (its response shows a web fetch). The run stops.";
const card = (error: string) => renderToStaticMarkup(<FailureCard runId="run-1" view={{ entryId: "entry", steps: [], checkpoints: [] } as unknown as StudioRunView}
  agent="no-search" failed={{ nodeId: "agent", nodeKind: "agent", error, attempts: 1, declared: 1, step: 1, input: undefined, durationMs: 1 }}
  title={(id) => id} canRetry={false} primary={false} onRetried={vi.fn()} />);

describe("a denied tool the provider ran anyway", () => {
  it("names the next step under the error", () => {
    expect(failureCause(SEARCHED, "agent")).toMatchObject({ kind: "denied-tool", next: "Remove web_search from deniedTools, or use a model that does not search." });
    expect(failureCause(FETCHED, "agent").next).toBe("Remove web_fetch from deniedTools, or use a model that does not fetch pages.");
    const html = card(SEARCHED);
    expect(html).toContain('data-testid="failure-next">Remove web_search from deniedTools, or use a model that does not search.</p>');
    expect(html).toContain(SEARCHED);
  });

  it("shows no gateway block when the run recorded no gateway request for the step", () => {
    expect(card(SEARCHED)).not.toContain("Gateway evidence");
    read.rows = [{ runId: "run-1", nodeId: "agent", sequence: 1, request: { requestKey: "k", callId: "c", executionId: "e", runtimeRunId: "r", model: "demo",
      turn: 0, phase: "final", evidence: { dispatched: true, gatewayRequestId: null, clientRequestId: "client-1" } } }];
    expect(card(SEARCHED)).toContain("Your request id client-1");
  });

  it("the model call that was made opens and says it stopped the run", () => {
    const call = { callId: "model_r_0", model: "anthropic:claude-sonnet-4-6", turn: 0, startedAt: null, durationMs: null, usage: null, costUsd: null,
      toolCalls: [], content: null, refused: SEARCHED } as StudioModelCall;
    const html = renderToStaticMarkup(<ModelDetails call={call} />);
    expect(html).toContain('data-testid="call-refused"');
    expect(html).toContain(`The run stopped on this call&#x27;s response: ${SEARCHED}`);
  });
});
