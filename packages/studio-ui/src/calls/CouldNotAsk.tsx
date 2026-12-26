// A tool call that had to ask a person, and could not (one concern): the project's app took no approval handler, so core
// refused the call before anybody was asked. Said in Chat under the reply and in the step's calls, with the line to change:
// an `app` that is a function gets Studio's own handler, and the next call asks here.

import type { ReactElement } from "react";
import { CopyButton } from "../connection/CopyButton.js";
import "./calls.css";

/** Core's whole reason when a call needs approval and nobody can be asked (packages/core/src/runtime.ts). */
const NO_HANDLER = "Tool approval is required, but no approval handler is configured.";

export const ASKING_APP_SNIPPET = `export const app = (studio: Record<string, unknown> = {}) =>
  createOmega({ ...studio, agents, providers });`;

/** Core's record of a call it refused for that reason. Whole and by its own fields: a log can hold the same sentence. */
const isRefusal = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.hasOwn(value, "approval") &&
  (value as { readonly approval?: unknown }).approval === "rejected" &&
  Object.hasOwn(value, "reason") &&
  (value as { readonly reason?: unknown }).reason === NO_HANDLER;

function parsed(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Whether a call was refused because nobody could be asked. Somebody who believes it sends the message again, so it is never
 * said of a call that ran, whatever that one gave back or failed with: a step's call says itself that it did not run
 * (`status`), and Chat's call holds core's refusal as its result and its reason as its error.
 */
export function couldNotAsk(call: {
  readonly status?: string;
  readonly ok?: boolean | null;
  readonly error?: unknown;
  readonly result?: unknown;
}): boolean {
  if (Object.hasOwn(call, "status"))
    return (
      call.status === "not-run" && (call.error === NO_HANDLER || isRefusal(parsed(call.error)))
    );
  return call.ok === false && call.error === NO_HANDLER && isRefusal(call.result);
}

/** The tools among `calls` that nobody could be asked about, each once. */
export function unaskedTools(
  calls: readonly (Parameters<typeof couldNotAsk>[0] & { readonly name: string })[],
): readonly string[] {
  return [...new Set(calls.filter(couldNotAsk).map((call) => call.name))];
}

export function CouldNotAsk({ tools }: { readonly tools: readonly string[] }): ReactElement {
  return (
    <div className="could-not-ask" role="note" data-testid="could-not-ask">
      <p>
        Studio could not ask you about{" "}
        {tools.map((name, index) => (
          <span key={name}>
            {index === 0 ? "" : index === tools.length - 1 ? " and " : ", "}
            <code>{name}</code>
          </span>
        ))}
        , so {tools.length === 1 ? "it" : "they"} did not run. The project's <code>app</code> passes
        no questions on. Export it as a function that takes them from Studio, with your own options,
        and send the message again:
      </p>
      <pre className="snippet" data-testid="could-not-ask-snippet">
        {ASKING_APP_SNIPPET}
      </pre>
      <CopyButton text={ASKING_APP_SNIPPET} label="Copy" testId="copy-asking-app" />
    </div>
  );
}
