// An answer in Chat can be copied as it was written, as in Graph; one that is still written, or has no text, cannot.
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { Transcript } from "./Transcript.js";

const html = (status: string, text: string, actions = true) =>
  renderToStaticMarkup(
    <Transcript
      navigation={[]}
      title="Support"
      loading={false}
      showTools={false}
      actions={actions}
      onChoose={() => undefined}
      onEdit={() => undefined}
      onRetry={() => undefined}
      messages={
        [
          { role: "user", turn: "t", text: "Hi" },
          { role: "agent", turn: "t", runId: "r", status, text, toolCalls: [], error: null },
        ] as unknown as StudioChatMessage[]
      }
    />,
  );
const offered = (page: string) =>
  page.match(/<button[^>]*data-testid="chat-copy"[^>]*>.*?<\/button>/)?.[0];

it("is offered once at an answer, by its name, also where nothing may be changed", () => {
  const button = offered(html("succeeded", "**Yes**, by Friday."));
  expect(button).toContain("Copy answer");
  expect(button).toContain('class="chat-action"');
  expect(offered(html("succeeded", "Yes", false))).toBeDefined();
  expect(offered(html("cancelled", "label 1"))).toBeDefined();
});

it("is not offered while the answer is written, or where there is no text", () => {
  expect(offered(html("running", "Yes, by"))).toBeUndefined();
  expect(offered(html("failed", ""))).toBeUndefined();
});
