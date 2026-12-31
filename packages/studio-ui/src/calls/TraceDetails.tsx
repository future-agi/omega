// One row of a turn's trace opened in place (STUDIO-10X §6.14; the owner's "I can't see traces"): everything Studio
// recorded for it, whole and in words. A step says what it was given and gave back (or its error, in place) by the
// answer rules the step view uses (render/answer-shape.ts, calm rules 9 and 12): an agent step's input or output is
// the agent's run record, and only what it said is shown; its ids, tool results, learning and memory counts are the
// runtime's, read in the step view's Show raw events ("Open this step"). It also says when it
// started (its offset from the turn's start), how long it took with no person's time in it, and its model calls'
// tokens and cost; a model call its model, tokens, latency, cost (priced, or "not priced" and why), the tools it asked
// for, what it was sent and what it answered; a tool call its arguments, result, progress, error and who let it run; a
// wait what was asked and what was decided, in its row's words ("Withdrawn when you stopped" for the question a Stop
// withdrew). A step's status is its row's too (stepStatus): the step a Stop ended while it waited for you says
// Cancelled, never "Waiting for you", and the record that asked before the run its decision resumed says "Asked you".
// A step's person's time is "Waiting for you" only while it still waits; else, as a wait's, "A person took". Values
// wrap and are never cut (calm rule 15). One action at most: "Open
// this step" on a step, "Try this call" on a model call of the turn's own steps (when the server tries calls and kept
// the prompt; a call made inside a child workflow says why it has none). A model call whose model had no price offers
// "Set a price", and one whose model has a price you set "Remove this price" (ModelPrice.tsx), unless the view is
// read-only; the trace is read again after either.

import type { ReactElement, ReactNode } from "react";
import type {
  StudioTraceModelCall, StudioTraceNode, StudioTraceStep, StudioTraceToolCall, StudioTraceTree, StudioTraceWait
} from "@omega/studio-protocol/client";
import { answerShape } from "../render/answer-shape.js";
import { SafeText } from "../render/SafeText.js";
import { AnswerBody } from "../story/AnswerView.js";
import { seconds } from "../story/run-line.js";
import { toolCallText } from "../story/call-meta.js";
import { ModelPrice } from "./ModelPrice.js";
import { ProviderDefaults, ReasoningSummary } from "./ProviderDefaults.js";
import { AskedRunLink, askedRunOf } from "./AskedRunLink.js";
import { askCallTimeoutMs, askOutcomeWords } from "./ask-words.js";
import { approvalWords, compact, costHint, costWorkWords, exactCostWords, modelRequestFailed, NOTHING_BILLED_WORDS, priceWords, PROMPT_SOURCE_WORDS, ranOnThisMachine, RUNS_HERE_WORDS, tokenWords } from "./call-words.js";
import {
  isChildCall, offsetWords, statusWords, stepStatus, stepWords, tookWords, traceCostWords, traceTokenWords, unpricedWhy, waitWords, type DecisionActors
} from "./trace-rows.js";
import { waitingWords } from "../run/reader-words.js";

export interface TraceActions {
  /**
   * Opens the step view of a step (its node), at the run of it the row is: the run that started at `startedAt`, as the
   * trace recorded it (null when Studio never saw it start). Never the row's `occurrence`: Timing counts only the runs
   * its turn ran, while a fork's or replay's record starts with the runs it took from the run it came from.
   */
  readonly openStep?: ((nodeId: string, startedAt: string | null) => void) | undefined;
  /** Opens Try this call on a model call, made in its step's run that started at `startedAt`; absent when the server cannot try calls. */
  readonly tryCall?: ((nodeId: string, callId: string, startedAt: string | null) => void) | undefined;
  /** Reads the trace again (after a price is set or removed, so its totals follow). */
  readonly refresh?: (() => void) | undefined;
  /** The view changes nothing (a narrow window): no price is set or removed from it. */
  readonly readOnly?: boolean | undefined;
}

export function TraceDetails({ node, tree, actions, actors }: {
  readonly node: StudioTraceNode | undefined; readonly tree: StudioTraceTree; readonly actions: TraceActions;
  /** Who made each decision (trace-rows.ts DecisionActors); a wait's Decision names no one it does not know. */
  readonly actors?: DecisionActors | undefined;
}): ReactElement {
  return (
    <div className="trace-details" data-testid="trace-details" data-kind={node?.kind ?? "run"}>
      {node === undefined ? <TurnFacts tree={tree} />
        : node.kind === "step" ? <StepFacts step={node} tree={tree} openStep={actions.openStep} />
          : node.kind === "model" ? <ModelFacts call={node} tree={tree} tryCall={actions.tryCall} pricing={actions.readOnly === true ? undefined : { refresh: actions.refresh }} />
            : node.kind === "tool" ? <ToolFacts call={node} tree={tree} />
              : <WaitFacts wait={node} tree={tree} actors={actors} />}
    </div>
  );
}

function TurnFacts({ tree }: { readonly tree: StudioTraceTree }): ReactElement {
  const turnCost = traceCostWords(tree.cost, tree.modelCalls, tree.tokens.reportedCalls);
  return (
    <dl className="facts">
      <Fact term="Wall-clock">{seconds(tree.wallMs)}{tree.live ? " so far" : ""}</Fact>
      <Fact term="Agent time" testId="trace-agent">{seconds(tree.agentMs)}</Fact>
      {tree.humanWaitMs > 0 && <Fact term={waitingWords()}>{seconds(tree.humanWaitMs)}</Fact>}
      {tree.idleMs >= 100 && <Fact term="Stopped">{seconds(tree.idleMs)} (omega dev was not running the turn)</Fact>}
      <Fact term="Calls">{tree.modelCalls} model · {tree.toolCalls} tool</Fact>
      {tree.modelCalls > 0 && <Fact term="Tokens">{tokenTotals(tree.tokens)}</Fact>}
      {tree.modelCalls > 0 && <Fact term="Cost" title={unpricedWhy(tree.cost) ?? nothingBilled(tree)}>{turnCost}{why(tree.cost, turnCost)}</Fact>}
    </dl>
  );
}

function StepFacts({ step, tree, openStep }: { readonly step: StudioTraceStep; readonly tree: StudioTraceTree; readonly openStep: TraceActions["openStep"] }): ReactElement {
  const status = stepStatus(step, tree);
  const stepCost = traceCostWords(step.cost, step.modelCalls, step.tokens.reportedCalls);
  return (
    <>
      <dl className="facts">
        <Fact term="Status">{stepWords(step, tree)}</Fact>
        <When node={{ ...step, status }} tree={tree} />
        {step.agentMs !== null && <Fact term="Agent time">{seconds(step.agentMs)}</Fact>}
        {step.humanWaitMs > 0 && <Fact term={status === "waiting" ? waitingWords() : "A person took"}>{seconds(step.humanWaitMs)}</Fact>}
        {(step.modelCalls > 0 || step.toolCalls > 0) && <Fact term="Calls">{step.modelCalls} model · {step.toolCalls} tool</Fact>}
        {step.modelCalls > 0 && <Fact term="Tokens">{tokenTotals(step.tokens)}</Fact>}
        {step.modelCalls > 0 && <Fact term="Cost" title={unpricedWhy(step.cost) ?? nothingBilled(step)}>{stepCost}{why(step.cost, stepCost)}</Fact>}
      </dl>
      {step.error !== null && <Part title="Error" testId="trace-error"><pre className="value failure-error">{step.error}</pre></Part>}
      <Part title="Input" testId="trace-input"><Said value={step.input} empty="Nothing was recorded." /></Part>
      {step.error === null && <Part title="Output" testId="trace-output"><Said value={step.output} empty={step.output === null && step.nodeKind === null ? "Nothing was recorded." : "It returned nothing."} /></Part>}
      {openStep !== undefined && (
        <button type="button" className="link-button" onClick={() => openStep(step.nodeId, step.startedAt)} data-testid="trace-open-step">Open this step</button>
      )}
    </>
  );
}

function ModelFacts({ call, tree, tryCall, pricing }: {
  readonly call: StudioTraceModelCall; readonly tree: StudioTraceTree; readonly tryCall: TraceActions["tryCall"];
  readonly pricing: { readonly refresh: TraceActions["refresh"] } | undefined;
}): ReactElement {
  const work = costWorkWords(call.call);
  const cost = work !== undefined && call.call.costUsd !== null ? exactCostWords(call.call.costUsd) : traceCostWords(call.cost, 1, call.tokens.reportedCalls);
  const content = call.call.content;
  return (
    <>
      <dl className="facts">
        <Fact term="Model">{call.call.model}</Fact>
        <When node={call} tree={tree} />
        <Fact term="Tokens" testId="trace-tokens">{tokenWords(call.call.usage)}</Fact>
        <Fact term="Cost" testId="trace-cost" title={unpricedWhy(call.cost) ?? costHint(call.call)}>
          {cost}{work !== undefined && <span className="quiet"> = {work}</span>}{why(call.cost, cost)}
          {ranOnThisMachine(call.call) && <span className="quiet trace-why" data-testid="trace-runs-here">{call.tokens.reportedCalls === 0 ? ` · ${RUNS_HERE_WORDS}` : ` (${RUNS_HERE_WORDS})`}</span>}
        </Fact>
        {call.call.price !== undefined && <Fact term="Price">{priceWords(call.call.price)}</Fact>}
        {call.call.toolCalls.length > 0 && <Fact term="Asked for">{call.call.toolCalls.map((tool) => tool.name).join(", ")}</Fact>}
        {call.call.appliedDefaults !== undefined && (
          <Fact term="Provider defaults" testId="trace-provider-defaults"><ProviderDefaults applied={call.call.appliedDefaults} /></Fact>
        )}
        {call.call.refused !== undefined && <Fact term="Stopped" testId="trace-refused">The run stopped on this call&apos;s response: {call.call.refused}</Fact>}
      </dl>
      {pricing !== undefined && (
        <ModelPrice model={call.call.model} refresh={pricing.refresh} offer
          unpriced={call.cost.unpriced.some((item) => item.model === call.call.model && item.reason === "no-price" && !item.pricedNow)} />
      )}
      {modelRequestFailed(call.call) ? <p className="muted">No model response was recorded.</p>
        : content === null ? <p className="muted">Its prompt and reply were not kept{tree.nodes.some((node) => node.kind === "tool" && node.id === call.parentId)
        ? " for this agent tool's model call." : " (omega dev was started with --content-lane=off)."}</p> : (
        <>
          <Part title="What it was sent" testId="trace-prompt">
            <p className="muted calls-note">{PROMPT_SOURCE_WORDS[content.promptSource]}</p>
            <ol className="prompt-list">
              {content.prompt.map((message, index) => (
                <li key={index} className="prompt-message" data-role={message.role} data-testid="prompt-message">
                  <span className="prompt-role">{message.role}</span>
                  {message.content !== "" && <SafeText value={message.content} />}
                  {message.toolCalls !== undefined && <span className="muted">Called {message.toolCalls.map((item) => item.name).join(", ")}</span>}
                  {message.truncated === true && <span className="muted">Cut: longer than Studio keeps.</span>}
                </li>
              ))}
            </ol>
          </Part>
          <Part title="What it answered" testId="trace-reply"><SafeText value={content.response} empty="No text: the model only asked for tools." /></Part>
          {content.reasoningSummary !== undefined && <ReasoningSummary text={content.reasoningSummary} testId="trace-reasoning-summary" />}
        </>
      )}
      {tryCall !== undefined && content !== null && !isChildCall(call) && (
        <button type="button" className="link-button" onClick={() => tryCall(call.nodeId, call.call.callId, stepStart(call, tree))} data-testid="trace-try-call">Try this call</button>
      )}
      {tryCall !== undefined && content !== null && isChildCall(call) && (
        <p className="quiet" data-testid="trace-child-call">Made inside a child workflow: Try this call tries the calls of this turn's own steps.</p>
      )}
    </>
  );
}

/** When the step run a call was made in started (its parent step's start); null when the tree has no such step. */
function stepStart(call: StudioTraceModelCall, tree: StudioTraceTree): string | null {
  return tree.nodes.find((node) => node.kind === "step" && node.id === call.parentId)?.startedAt ?? null;
}

function ToolFacts({ call, tree }: { readonly call: StudioTraceToolCall; readonly tree: StudioTraceTree }): ReactElement {
  const tool = call.call;
  const asked = askedRunOf(tool);
  return (
    <>
      <dl className="facts">
        <Fact term="Status">{tool.ask === undefined ? statusWords(call) : askOutcomeWords(tool.ask, askCallTimeoutMs(tool), tool.toolName)}</Fact>
        {asked !== undefined && asked.agentId !== null && <Fact term="Asked run"><AskedRunLink ask={asked} /></Fact>}
        <When node={call} tree={tree} />
        <Fact term="Called by">{tool.source === "model" ? "The model" : "This step"}</Fact>
        {tool.approval !== undefined && <Fact term="Asked first">{approvalWords(tool.approval)}{tool.approval.reason === null ? "" : `: ${tool.approval.reason}`}</Fact>}
      </dl>
      <Part title="Call" testId="trace-arguments">
        {tool.arguments === null ? <p className="muted">Its arguments were not kept (content lane off), or it had none.</p> : <SafeText value={toolCallText(tool).full} />}
      </Part>
      {tool.progress.length > 0 && (
        <Part title="Progress" testId="trace-progress"><ol className="progress-list">{tool.progress.map((update, index) => <li key={index}>{compact(update)}</li>)}</ol></Part>
      )}
      {tool.error !== null && <Part title="Error" testId="trace-error"><pre className="value failure-error">{tool.error}</pre></Part>}
      {tool.result !== undefined && <Part title="Result" testId="trace-result"><SafeText value={tool.result} /></Part>}
    </>
  );
}

function WaitFacts({ wait, tree, actors }: { readonly wait: StudioTraceWait; readonly tree: StudioTraceTree; readonly actors: DecisionActors | undefined }): ReactElement {
  return (
    <dl className="facts">
      <Fact term="Asked about">{wait.label ?? "A decision"}</Fact>
      <Fact term="Decision" testId="trace-decision">{waitWords(wait, tree, actors)}</Fact>
      <When node={wait} tree={tree} took="A person took" />
    </dl>
  );
}

/** When it started (its offset from the turn's start) and how long it took. */
function When({ node, tree, took = "Took" }: { readonly node: StudioTraceNode; readonly tree: StudioTraceTree; readonly took?: string }): ReactElement {
  const offset = offsetWords(node);
  const length = tookWords(node, tree.live);
  return (
    <>
      <Fact term="Started" testId="trace-offset">{offset === undefined ? "Not recorded" : `${offset} after the turn started`}</Fact>
      {length !== "" && <Fact term={took} testId="trace-took">{length}</Fact>}
    </>
  );
}

function tokenTotals(tokens: StudioTraceTree["tokens"]): string {
  if (tokens.reportedCalls === 0) return "No token counts reported";
  return `${tokens.input} in · ${tokens.output} out${tokens.reasoning > 0 ? ` · ${tokens.reasoning} thinking` : ""} · ${traceTokenWords(tokens, tokens.reportedCalls)}`;
}

/** A total of exactly $0 over priced calls, said on hover in words true either way (see call-words.ts). */
function nothingBilled({ cost, modelCalls, tokens }: Pick<StudioTraceTree, "cost" | "modelCalls" | "tokens">): string | undefined {
  return tokens.reportedCalls > 0 && cost.usd === 0 && cost.pricedCalls >= modelCalls ? NOTHING_BILLED_WORDS : undefined;
}

/** Why a cost is missing, said after it (not only on hover), unless the cost's own words `said` it. */
function why(cost: StudioTraceTree["cost"], said: string | undefined): ReactNode {
  const words = unpricedWhy(cost);
  return words === undefined || words === said ? null : <span className="quiet trace-why" data-testid="trace-unpriced"> ({words})</span>;
}

/** A step's input or output by the answer rules (never the runtime's record), whole: the trace is where it is read in full. */
function Said({ value, empty }: { readonly value: unknown; readonly empty: string }): ReactElement {
  return answerShape(value).kind === "empty" ? <p className="muted">{empty}</p> : <div className="trace-said"><AnswerBody output={value} whole /></div>;
}

function Fact({ term, testId, title, children }: {
  readonly term: string; readonly testId?: string; readonly title?: string | undefined; readonly children: ReactNode;
}): ReactElement {
  return <div className="fact" data-testid={testId}><dt>{term}</dt><dd title={title}>{children}</dd></div>;
}

function Part({ title, testId, children }: { readonly title: string; readonly testId: string; readonly children: ReactNode }): ReactElement {
  return <section className="about-section" data-testid={testId}><h3 className="section-title">{title}</h3>{children}</section>;
}
