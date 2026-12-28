// A turn that was cut off, and whose agent was changed since: Continue is refused by the server then, so the bar offers Run again
// and says what it means. Without a way to run it again, or where the agent is the same, Continue stays.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ComposerBar, type ComposerBarProps } from "./ComposerBar.js";

const bar = (
  phase: Partial<Extract<ComposerBarProps["phase"], { kind: "interrupted" }>>,
  onRunAgain: (() => void) | undefined = () => undefined,
) =>
  renderToStaticMarkup(
    <ComposerBar
      agent="Support"
      phase={{ kind: "interrupted", during: "Ask", cause: "reload", ...phase }}
      onCancel={() => undefined}
      onContinue={() => undefined}
      onRunAgain={onRunAgain}
      busy={false}
      problem={undefined}
    />,
  );

describe("a cut-off turn of an agent that was changed", () => {
  it("offers Run again in place of Continue, and says that it starts from the beginning", () => {
    const html = bar({ changed: true });
    expect(html).toContain(
      "Support was changed since, so this turn cannot go on where it stopped.",
    );
    expect(html).toContain("what it already did can happen a second time");
    expect(html).toMatch(/data-testid="interrupted-run-again"[^>]*>Run again</u);
    expect(html).not.toContain(">Continue<");
  });

  it("offers Continue where the agent is the same, and where it cannot be run again", () => {
    for (const html of [bar({ changed: false }), bar({}), renderBare()]) {
      expect(html).toContain(">Continue<");
      expect(html).not.toContain("Run again");
    }
  });

  it("says how the worker ended, and that another run may have ended it", () => {
    expect(bar({ cause: "crash", exit: { code: 3, signal: null, runs: 2 } })).toContain(
      "Interrupted: the worker running your code exited with code 3 (2 runs were going: any of them may have ended it) during ",
    );
  });
});

function renderBare(): string {
  return renderToStaticMarkup(
    <ComposerBar
      agent="Support"
      phase={{ kind: "interrupted", during: "Ask", cause: "reload", changed: true }}
      onCancel={() => undefined}
      onContinue={() => undefined}
      busy={false}
      problem={undefined}
    />,
  );
}
