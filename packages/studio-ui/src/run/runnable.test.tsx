// An entry the server cannot run is shown, never offered a Run: the run bar says why in place of Run.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RunBar } from "./RunBar.js";
import { AGENT_NOT_RUNNABLE, NO_APP_NOT_RUNNABLE, notRunnableReason } from "./runnable.js";

const bar = (notRunnable: string | undefined) => renderToStaticMarkup(
  <RunBar title="Probe" run={undefined} inputOpen={false} busy={false} reconnecting={false} problem={undefined}
    onOpenInput={() => undefined} onCancel={() => undefined} onContinue={() => undefined} onNewRun={() => undefined} notRunnable={notRunnable} />
);

describe("the page reads `runnable`", () => {
  it("says why an entry the server cannot run is shown only, by kind; says nothing for one it can run, or one not read yet", () => {
    expect(notRunnableReason({ kind: "agent", runnable: false, status: "ready" })).toBe(AGENT_NOT_RUNNABLE);
    expect(AGENT_NOT_RUNNABLE).toBe("Shown only: to chat with this agent, export an app (createOmega) beside it.");
    expect(notRunnableReason({ kind: "workflow", runnable: false, status: "ready" })).toBe(NO_APP_NOT_RUNNABLE);
    expect(NO_APP_NOT_RUNNABLE).toBe("Shown only: its module exports no app (createOmega) to run it with.");
    expect(notRunnableReason({ kind: "team", runnable: false, status: "ready" })).toBe(NO_APP_NOT_RUNNABLE);
    expect(notRunnableReason({ kind: "workflow", runnable: true, status: "ready" })).toBeUndefined();
    // A load error is said by the entry's own error line, not here.
    expect(notRunnableReason({ kind: "workflow", runnable: false, status: "error" })).toBeUndefined();
    expect(notRunnableReason(undefined)).toBeUndefined();
  });

  it("the run bar offers no Run for it and says why instead; a runnable entry gets Run", () => {
    const shown = bar(notRunnableReason({ kind: "agent", runnable: false, status: "ready" }));
    expect(shown).toContain('data-testid="not-runnable"');
    expect(shown).not.toContain('data-testid="run-action"');
    const runnable = bar(undefined);
    expect(runnable).toContain('data-testid="run-action"');
    expect(runnable).not.toContain('data-testid="not-runnable"');
  });
});
