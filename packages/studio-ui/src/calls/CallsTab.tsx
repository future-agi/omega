// A node's Calls tab (UX spec §4.7): the node's model and tool calls in the order they began. Each row says what
// was called, how it went, how long it took and one line more (tokens, what the model asked for, who approved a tool
// call that asked first, a tool's latest progress or its error); opening a row shows what it was sent and what came back. A model call that is still
// streaming shows its text as it arrives. On the `off` content lane the calls are listed without what they said.
// In a fork or replay, a step the run took from its parent made its calls there: the tab says so and links that run,
// and says a node made no calls only of the steps this run executed.

import { useState, type ReactElement, type ReactNode } from "react";
import type { StudioModelCall, StudioNodeCall, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { ParentLink } from "../fork/LineageNote.js";
import { callsLineageWords, type NodeOrigins, type ParentRun } from "../fork/lineage.js";
import { Icon } from "../icons/icons.js";
import { SafeText } from "../render/SafeText.js";
import {
  approvalWords, compact, costHint, costWords, costWorkWords, durationWords, exactCostWords, modelRequestFailed, modelSummary, priceWords, PROMPT_SOURCE_WORDS, tokenWords, toolSummary,
  TOOL_STATUS_WORDS, UNKNOWN_USAGE_COST
} from "./call-words.js";
import { couldNotAsk, CouldNotAsk } from "./CouldNotAsk.js";
import { ProviderDefaults, ReasoningSummary } from "./ProviderDefaults.js";
import { TAG_WORDS } from "./tool-decision.js";
import { askCallTimeoutMs, askOutcomeWords } from "./ask-words.js";
import type { NodeCallsState } from "./useNodeCalls.js";
import "./calls.css";

/** Where the node's step records came from (a fork or replay takes some from its parent), when the run has been read. */
export interface CallsLineage {
  readonly origins: NodeOrigins;
  readonly parent: ParentRun | undefined;
  readonly openParent: ((runId: string) => void) | undefined;
}

export interface CallsTabProps {
  readonly state: NodeCallsState;
  readonly running: boolean;
  readonly lineage?: CallsLineage | undefined;
  /**
   * Every call open, read as a page (the step view's "Show every call", calm rule 14): each head is a heading, not a
   * button, so the list adds no control, and no call id is shown (rule 9; it is in Show raw events).
   */
  readonly expanded?: boolean;
}

export function CallsTab({ state, running, lineage, expanded = false }: CallsTabProps): ReactElement {
  const { calls, live, problem } = state;
  const nested = state.nested ?? [];
  if (problem !== undefined && calls === undefined) return <CallsReadProblem problem={problem} retained={false} />;
  if (calls === undefined) return <p className="muted" role="status">Reading the calls…</p>;
  const taken = lineage?.parent === undefined ? undefined : callsLineageWords(lineage.origins, lineage.parent);
  const empty = emptyWords(running, lineage?.origins);
  return (
    <div className="calls" data-testid="node-calls" data-content-lane={calls.contentLane}>
      {problem !== undefined && <CallsReadProblem problem={problem} retained />}
      {calls.contentLane === "off" && (
        <p className="muted calls-note" data-testid="calls-lane-off" data-kept={keptBefore(calls.calls) ? "earlier" : "none"}>
          {keptBefore(calls.calls)
            ? "This run was recorded while Studio kept what calls said, so it is shown as kept. New runs keep no prompts, model text or " +
              "tool arguments (omega dev --content-lane=off)."
            : "Studio keeps no prompts, model text or tool arguments for these calls (omega dev --content-lane=off)."}
        </p>
      )}
      {taken !== undefined && lineage?.parent !== undefined && (
        <p className="muted calls-note" data-testid="calls-lineage" data-parent-run-id={lineage.parent.runId}>
          {taken.before}<ParentLink parent={lineage.parent} openRun={lineage.openParent} testId="calls-lineage-parent" />{taken.after}
        </p>
      )}
      {calls.calls.length === 0 && live === null && nested.length === 0 && empty !== undefined && <p className="muted" data-testid="calls-empty">{empty}</p>}
      <ol className="call-list">
        {calls.calls.map((row) => <CallRow key={`${row.kind}:${row.call.callId}`} row={row} expanded={expanded} live={running} />)}
        {live !== null && (
          <li className="call" data-testid="call-streaming" data-turn={live.turn}>
            <div className="call-line">
              <Icon name="agent" size={14} />
              <span className="call-name">{live.model}</span>
              <span className="call-status" data-status="running">Answering…</span>
            </div>
            <pre className="value call-live" data-testid="call-live-text" aria-live="polite">{live.text}</pre>
          </li>
        )}
        {nested.map((item) => (
          <li key={item.ns.join("/")} className="call" data-testid="call-nested-streaming" data-ns={item.ns.join("/")} data-turn={item.turn}>
            <div className="call-line">
              <Icon name="agent" size={14} />
              <span className="call-name" data-testid="call-nested-label">{item.ns.at(-1)}</span>
              <span className="call-meta">{item.model}</span>
              <span className="call-status" data-status="running">Answering…</span>
            </div>
            <pre className="value call-live" data-testid="call-nested-text" aria-live="polite">{item.text}</pre>
          </li>
        ))}
      </ol>
    </div>
  );
}

// Recovery is guidance only: rendering an error never starts a read or changes the call list's owner.
function CallsReadProblem({ problem, retained }: { readonly problem: string; readonly retained: boolean }): ReactElement {
  return (
    <>
      <p className="problem" role="alert">{retained ? "The call list could not be refreshed: " : "Studio could not read the calls: "}{problem}</p>
      <p className="muted calls-note">Reload this page to read the calls again.</p>
    </>
  );
}

/**
 * What an empty list says, of the steps this run executed only: nothing when every step of the node was taken from the
 * parent (the lineage line says where its calls are), and that it has not run when it has no step at all.
 */
export function emptyWords(running: boolean, origins: NodeOrigins | undefined): string | undefined {
  if (origins === undefined) return running ? "No calls yet." : "This step made no model or tool calls.";
  if (origins.own === 0 && origins.taken.length > 0) return undefined;
  if (running) return "No calls yet.";
  if (origins.own === 0) return "This node has not run in this run.";
  if (origins.taken.length > 0) return "In this run it made no model or tool calls.";
  return origins.own === 1 ? "This step made no model or tool calls." : "Its steps made no model or tool calls.";
}

/** Whether any call shows what it said: a run recorded on the local lane, opened after a restart with the lane off. */
function keptBefore(calls: readonly StudioNodeCall[]): boolean {
  return calls.some((row) => row.kind === "model" ? (row.call as StudioModelCall).content !== null
    : (row.call as StudioNodeToolCall).arguments !== null || (row.call as StudioNodeToolCall).result !== undefined);
}

/** An ask's row status: only an answer reads as succeeded; a failed ask as failed; any other outcome is not a success. */
function askRowStatus(ask: NonNullable<StudioNodeToolCall["ask"]>): StudioNodeToolCall["status"] {
  return ask.status === "done" ? "succeeded" : ask.status === "failed" ? "failed" : "waiting";
}

/** A call still open in a run that is not at work: the run was cut off during it, and its end was never recorded. */
const CUT_OFF_WORDS = "Cut off";

function CallRow({ row, expanded, live }: { readonly row: StudioNodeCall; readonly expanded: boolean; readonly live: boolean }): ReactElement {
  const [toggled, setOpen] = useState(false);
  const open = expanded || toggled;
  const model = row.kind === "model" ? row.call as StudioModelCall : undefined;
  const tool = row.kind === "tool" ? row.call as StudioNodeToolCall : undefined;
  const status = model !== undefined && modelRequestFailed(model) ? "failed" : tool?.ask !== undefined ? askRowStatus(tool.ask) : tool?.status ?? "succeeded";
  const summary = model !== undefined ? `${tokenWords(model.usage)} · ${modelSummary(model)}` : toolSummary(tool!);
  const head = (
    <>
      <span className="call-line">
        <Icon name={model !== undefined ? "agent" : "tool"} size={14} />
        <span className="call-name">{model?.model ?? tool?.toolName}</span>
        {tool?.tag != null && <span className="tool-tag" data-tag={tool.tag} title={TAG_WORDS[tool.tag].about}>{TAG_WORDS[tool.tag].word}</span>}
        {tool !== undefined && (tool.ask === undefined
          ? <span className="call-status" data-status={tool.status}>{!live && tool.status === "running" ? CUT_OFF_WORDS : TOOL_STATUS_WORDS[tool.status]}</span>
          : <span className="call-status" data-status={askRowStatus(tool.ask)} data-ask={tool.ask.status}>{askOutcomeWords(tool.ask, askCallTimeoutMs(tool), tool.toolName)}</span>)}
        <span className="call-time">{model !== undefined ? durationWords(model.durationMs) : tool!.status === "running" || tool!.status === "waiting"
          ? "" : durationWords(tool!.durationMs)}</span>
      </span>
      {summary !== "" && <span className="call-summary" data-testid="call-summary">{summary}</span>}
    </>
  );
  return (
    <li className="call" data-testid="call" data-kind={row.kind} data-call-id={row.call.callId} data-status={status}
      data-name={model?.model ?? tool?.toolName}>
      {expanded
        ? <div className="call-head call-head-static" data-testid="call-head">{head}</div>
        : <button type="button" className="call-head" aria-expanded={open} onClick={() => setOpen((value) => !value)} data-testid="call-head">{head}</button>}
      {open && model !== undefined && <ModelDetails call={model} />}
      {open && tool !== undefined && <ToolDetails call={tool} plain={expanded} />}
    </li>
  );
}

/** A model call opened: its place in the step, tokens, the price it was priced at and how its cost was worked out, then what it said. */
export function ModelDetails({ call }: { readonly call: StudioModelCall }): ReactElement {
  const work = costWorkWords(call);
  return (
    <div className="call-body" data-testid="call-body">
      <dl className="facts">
        {/* The runtime's turn counts the step's own model calls (0 is its first); a "Turn" on the page is the conversation's. */}
        <Fact term="In this step">{`Model call ${call.turn + 1}`}</Fact>
        <Fact term="Tokens" testId="call-tokens">{tokenWords(call.usage)}</Fact>
        {call.price !== undefined && <Fact term="Price" testId="call-price">{priceWords(call.price)}</Fact>}
        <Fact term="Cost" testId="call-cost" title={costHint(call)}>
          {call.usage === null ? UNKNOWN_USAGE_COST : work !== undefined && call.costUsd !== null ? exactCostWords(call.costUsd) : costWords(call.costUsd)}{work !== undefined && <span className="quiet" data-testid="call-cost-work"> = {work}</span>}
        </Fact>
        {call.toolCalls.length > 0 && <Fact term="Asked for">{call.toolCalls.map((tool) => tool.name).join(", ")}</Fact>}
        {call.appliedDefaults !== undefined && (
          <Fact term="Provider defaults" testId="call-provider-defaults"><ProviderDefaults applied={call.appliedDefaults} /></Fact>
        )}
        {call.refused !== undefined && <Fact term="Stopped" testId="call-refused">The run stopped on this call&apos;s response: {call.refused}</Fact>}
      </dl>
      {modelRequestFailed(call) ? <p className="muted">No model response was recorded.</p> : call.content === null
        ? <p className="muted">Its prompt and reply were not kept.</p>
        : (
          <>
            <Section title="Prompt" testId="call-prompt">
              <p className="muted calls-note">{PROMPT_SOURCE_WORDS[call.content.promptSource]}</p>
              <ol className="prompt-list">
                {call.content.prompt.map((message, index) => (
                  <li key={index} className="prompt-message" data-role={message.role} data-testid="prompt-message">
                    <span className="prompt-role">{message.role}</span>
                    {message.content !== "" && <SafeText value={message.content} />}
                    {message.toolCalls !== undefined && <span className="muted">Calls {message.toolCalls.map((item) => item.name).join(", ")}</span>}
                    {message.truncated === true && <span className="muted">Cut: longer than Studio keeps.</span>}
                  </li>
                ))}
              </ol>
            </Section>
            <Section title="Reply" testId="call-reply">
              <SafeText value={call.content.response} empty="No text: the model only asked for tools." />
            </Section>
            {call.content.reasoningSummary !== undefined && <ReasoningSummary text={call.content.reasoningSummary} testId="call-reasoning-summary" />}
          </>
        )}
    </div>
  );
}

function ToolDetails({ call, plain }: { readonly call: StudioNodeToolCall; readonly plain: boolean }): ReactElement {
  const unasked = couldNotAsk(call);
  return (
    <div className="call-body" data-testid="call-body">
      {unasked && <CouldNotAsk tools={[call.toolName]} />}
      <dl className="facts">
        <Fact term="Called by">{call.source === "model" ? "The model" : "This step"}</Fact>
        {call.approval !== undefined && (
          <Fact term="Asked first" testId="call-approval">
            {approvalWords(call.approval)}{call.approval.reason === null ? "" : `: ${call.approval.reason}`}
          </Fact>
        )}
        {!plain && <Fact term="Call id">{call.callId}</Fact>}
      </dl>
      <Section title="Arguments" testId="call-arguments">
        {call.arguments === null ? <p className="muted">{unasked ? "Not kept: the call was refused before it ran." : "Not kept (content lane off), or none."}</p> : <SafeText value={call.arguments} />}
      </Section>
      {call.progress.length > 0 && (
        <Section title="Progress" testId="call-progress">
          <ol className="progress-list">{call.progress.map((update, index) => <li key={index} data-testid="progress-update">{compact(update)}</li>)}</ol>
        </Section>
      )}
      {call.error !== null && <Section title="Error" testId="call-error"><pre className="value failure-error">{call.error}</pre></Section>}
      {call.result !== undefined && <Section title="Result" testId="call-result"><SafeText value={call.result} /></Section>}
    </div>
  );
}

function Fact({ term, testId, title, children }: {
  readonly term: string; readonly testId?: string; readonly title?: string | undefined; readonly children: ReactNode;
}): ReactElement {
  return <div className="fact" data-testid={testId}><dt>{term}</dt><dd title={title}>{children}</dd></div>;
}

function Section({ title, testId, children }: { readonly title: string; readonly testId: string; readonly children: ReactNode }): ReactElement {
  return <section className="about-section" data-testid={testId}><h3 className="section-title">{title}</h3>{children}</section>;
}
