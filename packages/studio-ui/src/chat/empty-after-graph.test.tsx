// A fresh conversation whose only turn is a run started in Graph with fields: Chat shows that run, not the empty state,
// and the reply box says the next reply starts this conversation (there are no messages above) and does not see that run.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FreshNote } from "./FreshNote.js";
import { Transcript } from "./Transcript.js";

describe("Chat after a Graph run on a fresh conversation", () => {
  it("hides the empty state once a Graph run is there and says the next reply starts this conversation", () => {
    const graphRuns = [{ id: "workflow_run_g", createdAt: "2026-11-24T10:05:00Z", summary: "customer Dana · orderId B-77 · items 3", result: "Result: ok" }];
    const html = renderToStaticMarkup(
      <Transcript messages={[]} navigation={[]} title="Support" loading={false} showTools={false} actions={false}
        onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} graphRuns={graphRuns} onOpenGraphRun={() => undefined} />
    );
    expect(html).toContain('data-testid="chat-graph-run"');
    expect(html).not.toContain('data-testid="chat-empty"');
    expect(html).not.toContain("Say something to Support.");

    const fresh = renderToStaticMarkup(<FreshNote graphRuns={1} messages={0} />);
    expect(fresh).toMatch(/Your next reply starts this conversation/);
    expect(fresh).not.toMatch(/messages above/);
    expect(fresh).toMatch(/does not see the run started in Graph or its result/);

    const after = renderToStaticMarkup(<FreshNote graphRuns={1} messages={2} />);
    expect(after).toMatch(/sees the messages above/);
    expect(after).toMatch(/does not see the run started in Graph/);
  });
});
