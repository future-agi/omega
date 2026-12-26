// A tool call that had to ask a person, and could not (one concern): the project's app took no approval handler, so core
// refused the call before anybody was asked. Said in Chat under the reply and in the step's calls, with the line to change:
// an `app` that is a function gets Studio's own handler, and the next call asks here.

import type { ReactElement } from "react";
import { CopyButton } from "../connection/CopyButton.js";
import "./calls.css";

/** What core says when a call needs approval and nobody can be asked (packages/core/src/runtime.ts). */
const NO_HANDLER = "no approval handler is configured";

export const ASKING_APP_SNIPPET =
  "export const app = (studio) => createOmega({ ...studio, agents, providers });";

const says = (value: unknown): boolean => {
  if (typeof value === "string") return value.includes(NO_HANDLER);
  return (
    typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, "reason") &&
    says((value as { readonly reason?: unknown }).reason)
  );
};

/** Whether a call was refused because nobody could be asked; `error` is core's refusal, as text or as its record. */
export function couldNotAsk(call: {
  readonly error?: unknown;
  readonly result?: unknown;
}): boolean {
  return says(call.error) || says(call.result);
}

/** The tools among `calls` that nobody could be asked about, each once. */
export function unaskedTools(
  calls: readonly { readonly name: string; readonly error?: unknown; readonly result?: unknown }[],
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
