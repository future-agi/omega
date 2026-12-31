// The society runs of this project whose changes wait for a decision, under the board of a society: each member's
// result with the files it changed, and Accept, Reject and Accept verified. What stands here is the server's record:
// a decision that is refused leaves the result undecided and says why.

import { useCallback, useEffect, useState, type ReactElement } from "react";
import type {
  StudioSocietyReviewDecision,
  StudioSocietyReviewList,
} from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { ReviewQueueBody, type SocietyReviewQueueEntry } from "./SocietyReviewQueue.js";

type Review = StudioSocietyReviewList["reviews"][number];

const CHANGE_WORDS = { added: "new", changed: "changed", deleted: "deleted" } as const;

function changeWords({
  path,
  change,
  linkTarget,
  refused,
}: Review["entries"][number]["changes"][number]): string {
  const link = linkTarget === undefined ? "" : ` → ${linkTarget}`;
  return `${path}${link} (${CHANGE_WORDS[change]}${refused === undefined ? "" : `, never applied: ${refused}`})`;
}

function rowsOf(review: Review): readonly SocietyReviewQueueEntry[] {
  return review.entries.map((entry) => ({
    id: entry.id,
    memberId: entry.memberId,
    verdict: entry.verdict,
    decision: entry.decision,
    rollup: entry.rollup,
    diff: entry.changes.map(changeWords),
  }));
}

/** `refresh` changes when a run may have left something new to review. */
export function SocietyReviews({ refresh }: { readonly refresh: string }): ReactElement | null {
  const session = useOptionalConnection();
  const api = session?.connection.api;
  const epoch = session?.epoch;
  const [reviews, setReviews] = useState<readonly Review[]>([]);
  useEffect(() => {
    if (api?.societyReviews === undefined) return;
    let live = true;
    const load = (): void =>
      void api.societyReviews().then(
        (answer) => {
          if (live) setReviews(answer.reviews);
        },
        () => undefined, // the page itself says when Studio does not answer
      );
    load();
    // A run in a terminal leaves its review while this page is in the background.
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.removeEventListener("focus", load);
    };
  }, [api, epoch, refresh]);
  const replace = useCallback(
    (review: Review) =>
      setReviews((all) => all.map((item) => (item.runId === review.runId ? review : item))),
    [],
  );
  if (api === undefined || reviews.length === 0) return null;
  return (
    <>
      {reviews.map((review) => (
        <OneReview
          key={review.runId}
          review={review}
          onReview={replace}
          decide={(decision) => api.decideSocietyReview(review.runId, decision)}
        />
      ))}
    </>
  );
}

function OneReview({
  review,
  decide,
  onReview,
}: {
  readonly review: Review;
  readonly decide: (
    decision: StudioSocietyReviewDecision,
  ) => ReturnType<
    NonNullable<
      ReturnType<typeof useOptionalConnection>
    >["connection"]["api"]["decideSocietyReview"]
  >;
  readonly onReview: (review: Review) => void;
}): ReactElement {
  const [status, setStatus] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const send = async (decision: StudioSocietyReviewDecision): Promise<void> => {
    setBusy(true);
    setStatus("Applying…");
    try {
      const outcome = await decide(decision);
      onReview(outcome.review);
      setStatus(outcomeWords(outcome));
    } catch (error) {
      setStatus(
        `The decision did not go through: ${error instanceof Error ? error.message : "the decision was refused"}`,
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <ReviewQueueBody
      title={`Changes to review from ${review.runId}`}
      testId="society-change-review"
      entries={rowsOf(review)}
      busy={busy}
      status={status}
      onAccept={(entry) => send({ accept: [entry.id] })}
      onReject={(entry) => send({ reject: [entry.id] })}
      onBulkAcceptVerified={() => send({ acceptVerified: true })}
    />
  );
}

function outcomeWords(outcome: {
  readonly applied: readonly string[];
  readonly waiting: readonly string[];
  readonly withheld: readonly string[];
  readonly notApplied: readonly { readonly path: string; readonly reason: string }[];
}): string {
  const count = outcome.applied.length;
  return [
    `${count} ${count === 1 ? "file" : "files"} applied to the project.`,
    ...(outcome.waiting.length === 0
      ? []
      : [`Waiting for a member not decided yet: ${outcome.waiting.join(", ")}.`]),
    ...(outcome.withheld.length === 0
      ? []
      : [
          `Not applied in an accepted version, because it builds on a rejected one: ${outcome.withheld.join(", ")}.`,
        ]),
    ...outcome.notApplied.map((failure) => `Not applied: ${failure.path}, ${failure.reason}.`),
  ].join(" ");
}
