// What a person changed or typed for a question and has not sent, said where it would be lost (one concern): before Approve all,
// which approves every question as it was asked, and on a question that asks something else than the one the change was for.

import type { ReactElement } from "react";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { useDrafted, useStartedAnew } from "./kept-drafts.js";

const listed = (names: readonly string[]) =>
  names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;

/** The question before Approve all; `items` are the ones it approves. Nothing when none of them holds a change any more. */
export function UnsentBeforeAll({
  items,
  nameOf,
  approve,
  keep,
}: {
  readonly items: readonly StudioInterrupt[];
  readonly nameOf: (item: StudioInterrupt) => string;
  readonly approve: () => void;
  readonly keep: () => void;
}): ReactElement | null {
  const drafted = useDrafted(items.map((item) => item.id));
  const names = items.filter((item) => drafted.includes(item.id)).map(nameOf);
  if (names.length === 0) return null;
  return (
    <div className="decision-confirm" role="alert" data-testid="approve-all-unsent">
      <p>
        {`What you changed or typed for ${listed(names)} is not sent. Approve all approves ${names.length === 1 ? "it" : "them"} as first asked, without that.`}
      </p>
      <div className="decision-actions">
        <button
          type="button"
          className="button"
          data-variant="secondary"
          autoFocus
          data-testid="approve-all-keep"
          onClick={keep}
        >
          Keep deciding
        </button>
        <button
          type="button"
          className="button"
          data-variant="secondary"
          data-testid="approve-all-as-asked"
          onClick={approve}
        >
          Approve all as first asked
        </button>
      </div>
    </div>
  );
}

/** On a question at a place where a change was made for another request: the change is not used here. */
export function StartedAnew({ id }: { readonly id: string }): ReactElement | null {
  return useStartedAnew(id) ? (
    <p className="quiet" role="status" data-testid="decision-started-anew">
      What you had changed or typed here was for an earlier request. This is another one, so it
      stands as it is asked.
    </p>
  ) : null;
}
