// One change count. The chat diff ("See what changed", two runs step by step) and Compare (two saved points' state) count the
// same pair the same way: each changed field once, however many steps read or wrote it.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click } from "../presets/actions.test-helpers.js";
import { ComparePanel } from "./ComparePanel.js";
import { changeLines } from "./change-words.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

// The original and its fork: Research's content gained a value and a new name; Final read it and answered again.
const runsBefore = {
  Research: { input: { topic: "alpha" }, output: { content: { name: "a" } } },
  Final: { input: { topic: "alpha", content: { name: "a" } }, output: { answer: "A" } }
};
const runsAfter = {
  Research: { input: { topic: "alpha" }, output: { content: { name: "b", value: "v" } } },
  Final: { input: { topic: "alpha", content: { name: "b", value: "v" } }, output: { answer: "B" } }
};
const pointBefore = {
  nodes: { research: { content: { name: "a" } }, final: { answer: "A" } },
  state: { topic: "alpha", content: { name: "a" }, answer: "A" }, steps: [{ nodeId: "research" }, { nodeId: "final" }]
};
const pointAfter = {
  nodes: { research: { content: { name: "b", value: "v" } }, final: { answer: "B" } },
  state: { topic: "alpha", content: { name: "b", value: "v" }, answer: "B" }, steps: [{ nodeId: "research" }, { nodeId: "final" }]
};

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const summary = (words: "runs" | "checkpoint", before: unknown, after: unknown) => {
  host = new ActionHost(() => <ComparePanel from={{ label: "Branch 1 · Original" }} to={{ label: "Branch 2" }} before={before} after={after} testPrefix="panel" words={words} />);
  const text = renderToStaticMarkup(<>{host.tree}</>);
  return text.match(/class="field-diff-summary"[^>]*>([^<]*)</)?.[1];
};

describe("one change count for the chat diff and Compare", () => {
  it("counts each changed field once in both", () => {
    expect(changeLines(runsBefore, runsAfter, "runs").fields).toBe(3);
    expect(changeLines(pointBefore, pointAfter, "checkpoint").fields).toBe(3);
  });

  it("says the same count for the same pair, read as runs or as saved points", () => {
    const chat = summary("runs", runsBefore, runsAfter);
    host!.unmount(); host = undefined;
    const compare = summary("checkpoint", pointBefore, pointAfter);
    expect(chat).toBe("3 fields changed");
    expect(compare).toBe(chat);
  });

  it("shows one count when the raw changes are open", () => {
    host = new ActionHost(() => <ComparePanel from={{ label: "Branch 1 · Original" }} to={{ label: "Branch 2" }} before={runsBefore} after={runsAfter} testPrefix="panel" words="runs" />);
    click(host, "panel-raw-toggle");
    const text = renderToStaticMarkup(<>{host.tree}</>);
    expect(text.match(/fields? changed/g)).toHaveLength(1);
  });
});
