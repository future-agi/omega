// A line of code to copy, in the Subagents panel: the one to change when spawn calls were not allowed for lack of an approval
// hook (the empty state), or the raised cap to copy when a spawn was refused for the concurrency limit. It wraps inside its box,
// and its Copy button copies the exact unwrapped text, then says "Copied".

import { useState, type ReactElement } from "react";

export const SUBAGENT_FIX_SNIPPET = "export const app = (studio: ReturnType<typeof studioRuntimeHooks>) => createOmega({ ...studio, agents: [lead], providers, trace });";

/**
 * The change to copy when a spawn is refused for the concurrency limit: one above the limit the refusal names ("the limit
 * is 1" reads `maxConcurrent: 2`), or, when it names none, a comment saying the value goes higher than the current one.
 */
export function subagentCapSnippet(message: string | null): string {
  const limit = /the limit is (\d+)/.exec(message ?? "")?.[1];
  const value = limit === undefined ? "/* higher than the current limit */" : String(Number(limit) + 1);
  return `new SubagentSupervisor({ maxConcurrent: ${value} })`;
}

export function FixSnippet({ text = SUBAGENT_FIX_SNIPPET }: { readonly text?: string } = {}): ReactElement {
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void Promise.resolve(navigator.clipboard?.writeText(text)).then(() => setCopied(true), () => undefined);
  };
  return (
    <div className="subagents-fix">
      <pre className="subagents-fix-code"><code data-testid="subagents-fix-snippet">{text}</code></pre>
      <button type="button" className="subagents-fix-copy" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
    </div>
  );
}
