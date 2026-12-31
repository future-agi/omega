// What a run should have answered, as the person who rated it wrote it (a feedback item's `correction`): one concern. In the run's
// record it stands beside what the run did answer; next to the answer itself, and in the reviewer's list, it stands alone.

import { useEffect, useState, type ReactElement } from "react";
import {
  STUDIO_RUN_FEEDBACK_LIMITS,
  type StudioRunFeedback,
  type StudioRunFeedbackRequest,
} from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { answerShape, answerText } from "../render/answer-shape.js";
import { ownOf } from "../util/shared-guards.js";
import "./right-answer.css";

type Correction = NonNullable<StudioRunFeedbackRequest["correction"]>;

/** The right answer an item holds; one written through the API can be any JSON value. */
export function correctionOf(item: StudioRunFeedback): Correction | undefined {
  return ownOf(item, "correction") ?? undefined;
}
export const correctionText = (correction: Correction): string =>
  typeof correction === "string" ? correction : JSON.stringify(correction, null, 2);

/** What is typed as the right answer, ready to be sent: nothing when it is empty, and a value that was not text, not edited, as it was. */
export function typedCorrection(
  text: string,
  before?: Correction,
): { readonly correction?: Correction; readonly problem?: string } {
  if (text.trim() === "") return {};
  const correction = before !== undefined && correctionText(before) === text ? before : text.trim();
  const size = new TextEncoder().encode(JSON.stringify(correction)).length;
  return size > STUDIO_RUN_FEEDBACK_LIMITS.correction
    ? {
        problem: `The right answer is too long: at most ${STUDIO_RUN_FEEDBACK_LIMITS.correction / 1024} KB are kept.`,
      }
    : { correction };
}

/** The answer the run gave, as text. Undefined while it is read, and when the run has none or it cannot be read. */
export function useRunAnswer(runId: string | undefined): string | undefined {
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const [read, setRead] = useState<{ readonly runId: string; readonly text: string }>();
  useEffect(() => {
    if (runId === undefined || !ready) return;
    let live = true;
    connection
      .call((api) => api.getRun(runId))
      .then(
        (run) => {
          if (live) setRead({ runId, text: answerText(answerShape(ownOf(run, "output"))) });
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [connection, runId, ready, epoch]);
  return read !== undefined && read.runId === runId && read.text.trim() !== ""
    ? read.text
    : undefined;
}

/** Its place in a rating form: a quiet link, and the field once a person asks for it or there is one to change. */
export function RightAnswerField(props: {
  readonly value: string;
  readonly onChange: (text: string) => void;
  /** The run's answer, to begin with. */
  readonly answer: string | undefined;
  readonly testId: string;
}): ReactElement {
  const { value, onChange, answer, testId } = props;
  const [asked, setAsked] = useState(false);
  if (!asked && value === "")
    return (
      <p>
        <button
          type="button"
          className="link-button"
          onClick={() => setAsked(true)}
          data-testid={`${testId}-open`}
        >
          Write the right answer
        </button>
      </p>
    );
  return (
    <div className="right-answer-field">
      <label>
        <span>The right answer (optional)</span>
        <textarea
          value={value}
          rows={3}
          autoFocus={asked}
          onChange={(event) => onChange(event.target.value)}
          data-testid={testId}
        />
      </label>
      {answer !== undefined && value === "" && (
        <button
          type="button"
          className="link-button"
          onClick={() => onChange(answer)}
          data-testid={`${testId}-start`}
        >
          Start from its answer
        </button>
      )}
    </div>
  );
}

/** The right answer, beside `answer` (what the run answered) when that is given. */
export function RightAnswer(props: {
  readonly correction: Correction;
  readonly answer?: string | undefined;
}): ReactElement {
  return (
    <dl className="right-answer" data-testid="right-answer">
      {props.answer !== undefined && (
        <div>
          <dt>It answered</dt>
          <dd>{props.answer}</dd>
        </div>
      )}
      <div>
        <dt>The right answer</dt>
        <dd>{correctionText(props.correction)}</dd>
      </div>
    </dl>
  );
}
