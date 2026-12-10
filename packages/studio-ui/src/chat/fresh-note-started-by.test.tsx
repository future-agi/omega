// Deterministic fixtures only: the note under the reply box does not call a run that an API client or a schedule started
// "the run started in Graph"; a run started from this page keeps the Graph words.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FreshNote } from "./FreshNote.js";

describe("the fresh note names where its runs came from", () => {
  it("says a run started outside this chat for an API or schedule start", () => {
    const html = renderToStaticMarkup(<FreshNote graphRuns={1} messages={0} elsewhere={1} />);
    expect(html).toContain("It does not see the run started outside this chat or its result.");
    expect(html).not.toContain("Graph");
  });
  it("says runs started outside this chat when any of several came from elsewhere", () => {
    const html = renderToStaticMarkup(<FreshNote graphRuns={2} messages={1} elsewhere={1} />);
    expect(html).toContain("It does not see the runs started outside this chat or their results.");
  });
  it("keeps the Graph words when every run was started from this page", () => {
    expect(renderToStaticMarkup(<FreshNote graphRuns={1} messages={0} elsewhere={0} />)).toContain("the run started in Graph or its result");
  });
});
