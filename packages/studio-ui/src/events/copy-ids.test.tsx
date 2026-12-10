// The Raw level's ids (verdict S1-r10, P14 no slack): every id shown as text, one button copying them all, one per line.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CopyIds, IdList, idsText } from "./CopyText.js";

describe("the Raw level's ids", () => {
  it("copies every id shown, one per line", () => {
    expect(idsText([{ label: "Run", value: "workflow_run_1" }, { label: "Conversation", value: "thread_1" }]))
      .toBe("Run: workflow_run_1\nConversation: thread_1");
  });

  it("costs one control however many ids it shows", () => {
    const ids = [{ label: "Run", value: "workflow_run_1" }, { label: "Conversation", value: "thread_1" }, { label: "Trace", value: "trace_1" }];
    const html = renderToStaticMarkup(<><CopyIds ids={ids} /><IdList ids={ids} /></>);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Copy the run, conversation, trace ids"');
    for (const id of ["workflow_run_1", "thread_1", "trace_1"]) expect(html).toContain(`<code>${id}</code>`);
  });
});
