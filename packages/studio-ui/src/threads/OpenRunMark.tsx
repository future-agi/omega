// The run open in the conversations list carries a shape as well as aria-current, so it reads without colour. One concern.

import type { ReactElement } from "react";

export function OpenRunMark({ open }: { readonly open: boolean }): ReactElement | null {
  return open ? <span className="thread-run-open" data-testid="thread-run-open" aria-hidden="true">▸</span> : null;
}
