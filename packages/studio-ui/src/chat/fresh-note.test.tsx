// After a run started in Graph with fields, the reply box says in one plain sentence what the next reply sees and does not see;
// it never says replies start fresh (the chat's messages carry on). With no such run it says nothing. The Graph view's header names the open run: its words, in full in a title, nothing when none is open.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FreshNote } from "./FreshNote.js";
import { GraphRunLabel } from "./GraphRunLabel.js";

describe("FreshNote", () => {
  it("says what the next reply sees and does not see once a Graph run with fields is in the thread", () => {
    const html = renderToStaticMarkup(<FreshNote graphRuns={1} messages={2} />);
    expect(html).toContain('data-testid="chat-fresh-note"');
    expect(html).not.toMatch(/start fresh/i);
    expect(html).toMatch(/sees the messages above/);
    expect(html).toMatch(/does not see the run started in Graph/);
    expect(html).not.toMatch(/run_|workflow_/);
  });
  it("is nothing when no run was started in Graph", () => {
    expect(renderToStaticMarkup(<FreshNote graphRuns={0} messages={0} />)).toBe("");
  });
});

describe("GraphRunLabel", () => {
  it("names the open run, with the full words in its title", () => {
    const html = renderToStaticMarkup(<GraphRunLabel where="Turn 4 · Branch 1" />);
    expect(html).toContain('data-testid="graph-run-label"');
    expect(html).toContain('title="Turn 4 · Branch 1"');
    expect(html).toContain(">Turn 4 · Branch 1<");
  });
  it("is nothing before a run is open", () => {
    expect(renderToStaticMarkup(<GraphRunLabel where={undefined} />)).toBe("");
  });
});
