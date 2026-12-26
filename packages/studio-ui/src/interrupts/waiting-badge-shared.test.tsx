// Who opened a shared link looks on: what waits for an answer is not said to wait for them, in the header and on Home.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WaitingSection } from "../home/HomeSections.js";
import { WaitingBadge } from "./WaitingBadge.js";

const item = {
  id: "i1",
  runId: "r1",
  kind: "approval",
  nodeId: "n",
  threadId: "t",
  entryId: "e",
  workflowId: "w",
  createdAt: "2026-12-25T00:00:00.000Z",
} as unknown as StudioInterrupt;
const page = vi.hoisted(() => ({ info: {} as { sharedLink?: true } }));
vi.mock("../changes/ProjectProvider.js", () => ({
  useProject: () => ({ project: { threads: {}, runs: {} } }),
  useWaiting: () => ({ decisions: [item] }),
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({ connection: { info: page.info } }),
}));

const badge = () => renderToStaticMarkup(<WaitingBadge />);
const home = (items = [item, { ...item, id: "i2" }]) =>
  renderToStaticMarkup(
    <WaitingSection
      items={items}
      agentOf={() => "Desk"}
      titleOfThread={() => undefined}
      now={Date.parse("2026-12-25T00:10:00.000Z")}
    />,
  );
beforeEach(() => {
  page.info = {};
});

describe("what waits, on a shared link", () => {
  it("is counted, not addressed to who looks on", () => {
    page.info = { sharedLink: true };
    expect(badge()).toContain('aria-label="1 waiting in all chats"');
    expect(home()).toContain("Waiting for an answer");
    expect(home()).toContain("Desk has 2 questions waiting<");
    expect(home()).toContain(">Open ");
    expect(badge() + home()).not.toMatch(/for you|Review/);
  });

  it("reads the same with one that waits, of every kind", () => {
    page.info = { sharedLink: true };
    expect(home([item])).toContain("Desk needs an approval<");
    for (const kind of ["approval", "wait", "breakpoint", "tool"] as const)
      expect(home([{ ...item, kind }]), kind).not.toMatch(/\byou\b|\byour\b|Review/i);
    page.info = {};
    expect(home([item])).toContain("Desk needs your approval<");
  });

  it("waits for the person at the machine as before", () => {
    expect(badge()).toContain('aria-label="1 waiting for you in all conversations"');
    expect(home()).toContain("Waiting for you");
    expect(home()).toContain("Desk has 2 questions waiting for you");
    expect(home()).toContain(">Review ");
  });
});
