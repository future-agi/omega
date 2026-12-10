// The calls inside an agent step, under its story row (STUDIO-10X §6.4 item 3 "Nested loops", critique M6): one concern.
// A step that made model and tool calls shows "▸ 3 calls inside"; open, each call is a row 16 px in: "Model call 2 ·
// gemini-3.5-flash · 210 tokens · 1.1 s" or `lookup_order(order_id: "A-1001") → {"status": "held"}`. A model call's row
// opens the step view on that call (its list scrolled to it); a tool call's row opens its arguments and result in place,
// whole (rule 15). It sits inside the story row, which the density budget counts as content (calm rule 14).

import { useState, type ReactElement } from "react";
import type { StudioModelCall, StudioNodeCall, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { modelWord } from "../graph/node-words.js";
import { Icon } from "../icons/icons.js";
import { SafeText } from "../render/SafeText.js";
import { toolCallText } from "../story/call-meta.js";
import { seconds } from "../story/run-line.js";
import { AskedRunLink, askedRunOf } from "./AskedRunLink.js";
import { askCallTimeoutMs, askOutcomeWords } from "./ask-words.js";
import { compact, modelRequestFailed, TOOL_STATUS_WORDS } from "./call-words.js";

export interface StepNestedCallsProps {
  readonly calls: readonly StudioNodeCall[];
  /** The step ran more than once in the turn: the calls are every run's. */
  readonly repeated: boolean;
  /** Opens the step view on a model call. */
  readonly openModelCall: (callId: string) => void;
}

/** "Model call 2 · gemini-3.5-flash · 210 tokens · 1.1 s". */
export function modelRowWords(call: StudioModelCall, number: number): string {
  const tokens = call.usage?.totalTokens ?? null;
  return [`Model call ${number}`, modelWord(call.model), modelRequestFailed(call) ? "Failed" : undefined,
    tokens === null ? undefined : `${tokens} tokens`, call.durationMs === null ? undefined : seconds(call.durationMs)]
    .filter((part) => part !== undefined).join(" · ");
}

/**
 * `lookup_order(order_id: "A-1001") → {"status": "held"}`, its status when it did not succeed; an ask says how the ask
 * went (`ask_agent · Refused by Payroll · not sent`).
 */
export function toolRowWords(call: StudioNodeToolCall): string {
  const called = call.arguments === null ? call.toolName : toolCallText(call).short;
  if (call.ask !== undefined) return `${called} · ${askOutcomeWords(call.ask, askCallTimeoutMs(call), call.toolName)}`;
  if (call.status !== "succeeded") return `${called} · ${TOOL_STATUS_WORDS[call.status]}`;
  return call.result === undefined ? called : `${called} → ${compact(call.result)}`;
}

export function StepNestedCalls({ calls, repeated, openModelCall }: StepNestedCallsProps): ReactElement | null {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string | undefined>();
  if (calls.length === 0) return null;
  let models = 0;
  return (
    <div className="step-nested" data-testid="step-nested" data-open={open}>
      <button type="button" className="step-nested-toggle" aria-expanded={open} onClick={() => setOpen(!open)} data-testid="step-nested-toggle">
        <Icon name={open ? "collapse" : "expand"} size={12} /> {calls.length} {calls.length === 1 ? "call" : "calls"} inside{repeated ? " (every time it ran)" : ""}
      </button>
      {open && (
        <ol className="step-nested-rows">
          {calls.map((row) => {
            if (row.kind === "model") {
              models += 1;
              const call = row.call;
              return (
                <li key={`m:${call.callId}`} className="step-nested-row" data-testid="step-nested-call" data-kind="model" data-call-id={call.callId}>
                  <button type="button" className="step-nested-main" onClick={() => openModelCall(call.callId)} title="Open this call in the step's view">
                    <Icon name="agent" size={12} /> {modelRowWords(call, models)}
                  </button>
                </li>
              );
            }
            const call = row.call;
            const full = call.arguments === null ? call.toolName : toolCallText(call).full;
            return (
              <li key={`t:${call.callId}`} className="step-nested-row" data-testid="step-nested-call" data-kind="tool" data-status={call.status}>
                <button type="button" className="step-nested-main" aria-expanded={shown === call.callId} title={full}
                  onClick={() => setShown(shown === call.callId ? undefined : call.callId)}>
                  <Icon name="tool" size={12} /> {toolRowWords(call)}
                </button>
                {shown === call.callId && (
                  <div className="step-nested-detail" data-testid="step-nested-detail">
                    <SafeText value={full} />
                    {call.error !== null && <pre className="value failure-error">{call.error}</pre>}
                    {call.result !== undefined && <SafeText value={call.result} />}
                    {askedRunOf(call) !== undefined && <AskedRunLink ask={askedRunOf(call)!} />}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
