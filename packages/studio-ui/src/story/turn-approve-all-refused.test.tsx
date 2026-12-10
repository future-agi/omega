// Approve all on the story page for a caller whose list refuses running (a viewer): the story's "Approve all N" resumes the
// run, so it is in the one refused look (aria-disabled, the run ability's reason as its title, pointing at the first card's
// refusal line) and its click sends nothing. Cards and the story's other parts are stubbed; the connection's transport is stubbed.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StudioClientError, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import { parentRunOf } from "../fork/lineage.js";
import type { RunModel } from "../run/run-model.js";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { TurnView, type TurnViewProps } from "./TurnView.js";
import { CALLER_REFUSED_REASON } from "../connection/caller-may.js";
import { refusedLineId } from "../interrupts/decision-refused.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: (run: Pick<RunModel, "view"> | undefined) => parentRunOf(run?.view, {}) }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, gate: connection.gate, epoch: connection.epoch }) }));
vi.mock("../changes/ProjectProvider.js", () => ({ useWaiting: () => ({ pending: [], known: {}, record: (item: StudioInterrupt) => { recorded.push(item); } }) }));
vi.mock("../interrupts/DecisionCard.js", () => ({
  DecisionCard: ({ interrupt }: { interrupt: StudioInterrupt }) => <section data-testid="decision" data-interrupt-id={interrupt.id} />
}));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

type Sent = { method: string; path: string; body: unknown; headers: unknown };
let connection: {
  info: unknown;
  api: StudioClient; epoch: number; gate: { kind: "ready" }; report: () => void; subscribe(listener: () => void): () => void;
  subscribeIdentity(listener: () => void): () => void; call<T>(request: (api: StudioClient) => Promise<T>): Promise<T>;
};
let recorded: StudioInterrupt[], sent: Sent[], decided: number;
let answer: (body: { resolutions: { interruptId: string }[] }) => Promise<unknown>;

const at = "2026-11-18T10:00:00.000Z";
const view: StudioRunView = { id: "run-a", workflowId: "review", traceId: "", status: "interrupted", createdAt: at, updatedAt: at, startedAt: at,
  endedAt: null, output: null, supersteps: 1, steps: [], checkpoints: [], threadId: "t", entryId: "review" };
const approval = (id: string): StudioInterrupt => ({
  id, runId: "run-a", threadId: "t", entryId: "review", workflowId: "review", kind: "approval", nodeId: id, label: `Step ${id}`, key: id,
  checkpointId: "cp", reason: "Check it.", input: null, answerSchema: null, breakpoint: null, tool: null, decisions: ["approve", "reject"],
  status: "pending", createdAt: at, updatedAt: at, expiresAt: null, resolution: null
});
const wait = (id: string): StudioInterrupt => ({ ...approval(id), kind: "wait", reason: "Which amount?", decisions: ["answer"] });
const receiptFor = (interruptId: string) => ({ id: `rc-${interruptId}`, actor: "local", at, interruptId, runId: "run-a" });

let props: TurnViewProps;
let host: ActionHost | undefined;
const html = () => renderToStaticMarkup(host!.tree);
function render(decisions: StudioInterrupt[], blockedFile?: string): string {
  props = { ...props, record: { ...props.record, decisions }, activeDecision: decisions[0]!.id, blockedFile };
  host = new ActionHost(() => <TurnView {...props} />);
  return html();
}

beforeEach(() => {
  recorded = []; sent = []; decided = 0;
  answer = (body) => Promise.resolve({ receipts: body.resolutions.map((item) => receiptFor(item.interruptId)) });
  const api = { send: (method: string, path: string, body: never, headers: unknown) => { sent.push({ method, path, body, headers }); return answer(body); } } as unknown as StudioClient;
  connection = { info: undefined, api, epoch: 0, gate: { kind: "ready" }, report: () => undefined, subscribe: () => () => undefined,
    subscribeIdentity: () => () => undefined, call: (request) => request(connection.api) };
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", { matchMedia: (query: string): MediaQueryList => ({
    matches: false, media: query, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(),
    removeEventListener: vi.fn(), dispatchEvent: vi.fn(() => true)
  }) } satisfies Pick<Window, "matchMedia">);
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  props = { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "interrupted", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Review", graph: undefined, selected: true, saysPageStatus: true, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "https://studio.example.test/#/r/run-a",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => { decided += 1; },
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });


describe("Approve all on the story page for a caller who may not run", () => {
  it("shows Approve all 2 off, with the run ability's reason, and its click sends nothing", async () => {
    connection.info = { caller: { may: ["threads:create"] } };
    const markup = render([approval("a1"), approval("a2")]);
    const button = markup.match(/<button[^>]*data-testid="decision-approve-all"[^>]*>/)?.[0] ?? "";
    expect(button).toContain('aria-disabled="true"');
    expect(button).toContain(`title="${CALLER_REFUSED_REASON.run.replace("'", "&#x27;")}"`);
    expect(button).toContain(`aria-describedby="${refusedLineId("a1")}"`);
    click(host!, "decision-approve-all");
    await Promise.resolve(); await Promise.resolve();
    expect(sent).toEqual([]);
    expect(decided).toBe(0);
  });

  it("points Approve all at the reason line of the card shown (the decision picked with Decide), or at a line of its own when no card of the batch shows", () => {
    connection.info = { caller: { may: ["threads:create"] } };
    render([approval("a1"), approval("a2")]);
    props = { ...props, activeDecision: "a2" };
    const picked = renderToStaticMarkup(<TurnView {...props} />);
    expect(picked.match(/<button[^>]*data-testid="decision-approve-all"[^>]*>/)?.[0]).toContain(`aria-describedby="${refusedLineId("a2")}"`);
    const elsewhere = renderToStaticMarkup(<TurnView {...{ ...props, activeDecision: "in-another-turn" }} />);
    const target = elsewhere.match(/data-testid="decision-approve-all"[^>]*aria-describedby="([^"]+)"|aria-describedby="([^"]+)"[^>]*data-testid="decision-approve-all"/);
    const id = target?.[1] ?? target?.[2] ?? "";
    expect(id).not.toBe("");
    expect(elsewhere).toContain(`id="${id}"`);
    expect(elsewhere.split(CALLER_REFUSED_REASON.run.replace("'", "&#x27;")).length - 1, "said once beside it").toBeGreaterThanOrEqual(1);
  });

  it("an editor's Approve all 2 stays live and sends the batch", async () => {
    connection.info = { caller: { may: ["run", "threads:create"] } };
    const markup = render([approval("a1"), approval("a2")]);
    const button = markup.match(/<button[^>]*data-testid="decision-approve-all"[^>]*>/)?.[0] ?? "";
    expect(button).not.toContain("aria-disabled");
    click(host!, "decision-approve-all");
    await vi.waitFor(() => expect(sent).toHaveLength(1));
  });
});
