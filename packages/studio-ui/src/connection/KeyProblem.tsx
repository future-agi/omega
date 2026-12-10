// A key that did not work, in one look wherever it is said: a warning icon, an optional title and the words, as an alert, styled by
// .key-problem (reconnect.css). Used by the caller popover's Use a different key and a signed-in tab's wrong-link toast (both
// loaded later); the sign-in card (ReconnectView.tsx) draws the same markup inline, so this module stays off the first load.

import type { ReactElement, ReactNode } from "react";
import { Icon } from "../icons/icons.js";

export function KeyProblem({ title, children, id, testId, className }: {
  readonly title?: string; readonly children: ReactNode; readonly id?: string; readonly testId: string; readonly className?: string;
}): ReactElement {
  return (
    <div id={id} role="alert" className={`key-problem ${className ?? ""}`} data-testid={testId}>
      <Icon name="warning" className="key-problem-icon" />
      {title === undefined ? children : <div><h2>{title}</h2>{children}</div>}
    </div>
  );
}
