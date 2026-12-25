// Add a model under a reply that failed for its model's key (missing, or turned down by the provider): the sheet that the
// failure card in Graph opens (add-model/useModelGate.tsx), and then the same message is answered again. A send asks for a
// key only when there is none, so without this a key that the provider no longer takes could not be changed from Chat.
import { useState, type ReactElement } from "react";
import { useModelGateContext } from "../add-model/useModelGate.js";
import { failureCause } from "../failure/failure-cause.js";

export interface ChatAddModelProps {
  readonly entryId: string | undefined;
  readonly title: string;
  readonly error: string | null;
  /** Why this caller may not run the message again; null: he may. */
  readonly refused: string | null;
  /** Answers the message again. */
  readonly again: () => unknown;
}

export function ChatAddModel({
  entryId,
  title,
  error,
  refused,
  again,
}: ChatAddModelProps): ReactElement | null {
  const { addModel } = useModelGateContext();
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  if (
    addModel === undefined ||
    entryId === undefined ||
    error === null ||
    refused !== null ||
    failureCause(error, "agent").kind !== "credentials"
  )
    return null;
  const ask = () => {
    setAsking(true);
    setProblem(undefined);
    addModel({ id: entryId, label: title })
      .then(
        (go) => {
          if (go) again();
        },
        (reason: unknown) => {
          setProblem(
            `omega dev did not say what this agent needs: ${reason instanceof Error ? reason.message : String(reason)}`,
          );
        },
      )
      .finally(() => setAsking(false));
  };
  return (
    <>
      <button
        type="button"
        className="button"
        data-variant="secondary"
        data-testid="chat-add-model"
        disabled={asking}
        aria-busy={asking}
        onClick={ask}
      >
        Add a model
      </button>
      {problem !== undefined && (
        <span className="problem chat-error-next" role="alert">
          {problem}
        </span>
      )}
    </>
  );
}
