import { expect, it } from "vitest";
import { channelRunFailure, channelRunNotice } from "./channel-send.js";

it("counts withheld files without blaming a prior retried refusal for a later tool failure", () => {
  const failure = channelRunFailure({ steps: [
    { kind: "agent", status: "succeeded", metadata: { refusalObserved: true } },
    { kind: "tool", status: "failed", error: "offline" }
  ] });
  expect(failure).toEqual({ kind: "tool", refused: true });
  const notice = channelRunNotice("failed", { failure, output: [{ type: "file", filename: "private.pdf", mimeType: "application/pdf", data: "eA==" }] });
  expect(notice).toContain("so the file was not sent");
  expect(notice).not.toContain("private");
});
