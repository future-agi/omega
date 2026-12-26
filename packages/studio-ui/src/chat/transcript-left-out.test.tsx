// What was written of a reply that did not end is not given to the agent with the next message (the server leaves it out of
// the history), so the reply says so. One that ended, or that has no text, does not.
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { Transcript } from "./Transcript.js";

const shown = (status: string, text: string) =>
  renderToStaticMarkup(
    <Transcript
      navigation={[]}
      title="Support"
      loading={false}
      showTools={false}
      actions={false}
      onChoose={() => undefined}
      onEdit={() => undefined}
      onRetry={() => undefined}
      messages={[
        { role: "user", turn: "t", text: "Write a list" } as unknown as StudioChatMessage,
        {
          role: "agent",
          turn: "t",
          runId: "r",
          status,
          text,
          toolCalls: [],
          error: null,
        } as unknown as StudioChatMessage,
      ]}
    />,
  ).includes("The agent does not get this text with your next message.");

it.each(["cancelled", "failed", "refused", "interrupted"])(
  "is said of a reply that is %s, where it has text",
  (status) => {
    expect(shown(status, "label 1, label 2")).toBe(true);
    expect(shown(status, "")).toBe(false);
  },
);

it.each(["succeeded", "running", "waiting"])("is not said of one that is %s", (status) => {
  expect(shown(status, "label 1, label 2")).toBe(false);
});
