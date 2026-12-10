// What reviewers said about the latest reply shows in Chat as well as in Graph.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { ActionHost } from "../presets/actions.test-helpers.js";
import { Transcript } from "./Transcript.js";

// The lazy card is swapped for a stub that names the run it was given.
vi.mock("react", async (original) => {
  const real = await original<typeof import("react")>();
  const hooked = (await import("../presets/actions.test-helpers.js")).hookReact(real);
  const stub = (props: { runId: string | undefined }) => real.createElement("aside", { "data-testid": "review-summary-stub" }, props.runId);
  return { ...hooked, lazy: () => stub };
});

const user = { role: "user", turn: "t1", text: "Hi" } as unknown as StudioChatMessage;
const reply = (runId: string, status: string) => ({ role: "agent", runId, status, text: "Hello", toolCalls: [], error: null } as unknown as StudioChatMessage);
let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const show = async (messages: StudioChatMessage[]) => {
  host = new ActionHost(() => <Transcript messages={messages} navigation={[]} title="Agent" loading={false} showTools={false} actions={false} onChoose={() => undefined} onEdit={() => undefined} onRetry={() => undefined} />);
  for (let i = 0; i < 4; i++) await host.settle();
  return renderToStaticMarkup(host.tree);
};

describe("review card in Chat", () => {
  it("is shown for the latest finished reply", async () => {
    const shown = await show([user, reply("run_old", "succeeded"), user, reply("run_new", "succeeded")]);
    expect(shown).toContain('data-testid="review-summary-stub"');
    expect(shown).toContain("run_new");
    expect(shown).not.toContain(">run_old<");
  });
  it("is not shown while the reply is still running", async () => {
    expect(await show([user, reply("run_new", "running")])).not.toContain("review-summary-stub");
  });
});
