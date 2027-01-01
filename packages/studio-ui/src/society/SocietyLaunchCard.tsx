// The card before a society starts: how many agents it may have and at how many tokens it stops. With the numbers it
// opens with, Enter starts it. Closing it starts nothing.

import { useRef, useState, type ReactElement } from "react";
import { useModalFocus } from "../app/useModalFocus.js";
import {
  agentsOf,
  checkLaunch,
  FIRST_DRAFT,
  launchMetadata,
  needsTypedYes,
  tokensText,
  type LaunchDraft,
} from "./society-launch.js";
import "../run-options/run-options.css";
import "./society.css";

export interface SocietyLaunchCardProps {
  readonly input: unknown;
  /** Starts the run with the limits in its metadata. */
  readonly onStart: (metadata: ReturnType<typeof launchMetadata>) => void;
  readonly close: () => void;
}

export function SocietyLaunchCard({ input, onStart, close }: SocietyLaunchCardProps): ReactElement {
  const [draft, setDraft] = useState<LaunchDraft>(FIRST_DRAFT);
  const [tried, setTried] = useState(false);
  const root = useRef<HTMLFormElement>(null);
  useModalFocus(root, close, '[data-testid="society-launch-start"]');
  const check = checkLaunch(draft);
  const wrong = tried && !check.ok ? check : undefined;
  const set = (field: keyof LaunchDraft, value: string) =>
    setDraft((current) => ({ ...current, [field]: value }));
  const field = (name: keyof LaunchDraft, label: string, value: string) => (
    <label className="run-option">
      <span>{label}</span>
      <input
        data-testid={`society-launch-${name}`}
        inputMode="numeric"
        autoComplete="off"
        value={value}
        {...(wrong?.field === name
          ? { "aria-invalid": true, "aria-describedby": "society-launch-problem" }
          : {})}
        onChange={(event) => set(name, event.target.value)}
      />
    </label>
  );
  return (
    <div className="sheet-backdrop" onClick={close}>
      <form
        ref={root}
        className="sheet run-options"
        role="dialog"
        aria-modal="true"
        aria-labelledby="society-launch-title"
        data-testid="society-launch"
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          if (check.ok) {
            onStart(launchMetadata(check.limits));
            return;
          }
          setTried(true);
          root.current
            ?.querySelector<HTMLElement>(`[data-testid="society-launch-${check.field}"]`)
            ?.focus();
        }}
      >
        <h2 id="society-launch-title" className="panel-title">
          Start this society?
        </h2>
        <pre className="society-launch-input" data-testid="society-launch-input">
          {JSON.stringify(input, null, 2)}
        </pre>
        {field("agents", "Most agents", draft.agents)}
        {field("tokens", "Stops at so many tokens", tokensText(draft))}
        {needsTypedYes(draft) &&
          field(
            "typed",
            `Type ${agentsOf(draft)!.toLocaleString("en-US")} to allow that many agents`,
            draft.typed,
          )}
        <p className="quiet">
          Agents that the entry runs with its own code are not in this count of tokens.
        </p>
        {wrong !== undefined && (
          <p id="society-launch-problem" className="society-launch-problem" role="alert">
            {wrong.message}
          </p>
        )}
        <div className="run-options-actions">
          <button type="button" className="button" data-variant="secondary" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="button" data-testid="society-launch-start">
            Start
          </button>
        </div>
      </form>
    </div>
  );
}
