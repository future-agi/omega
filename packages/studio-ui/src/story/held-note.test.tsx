import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import { HeldNote } from "./HeldNote.js";

const at = "2026-11-29T12:07:30.000Z";
const view = (metadata?: StudioRunView["metadata"]): StudioRunView => ({ id: "recap", workflowId: "workflow", traceId: "t", status: "succeeded",
  createdAt: at, updatedAt: at, startedAt: at, endedAt: at, output: "Planner: queued recap delivered once.", supersteps: 1, steps: [], checkpoints: [],
  threadId: "thread", entryId: "team", ...(metadata === undefined ? {} : { metadata }) });
const held = { admittedAt: "2026-11-29T12:03:00.000Z", heldAt: "2026-11-29T12:03:01.000Z", releasedAt: "2026-11-29T12:07:04.000Z" };
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

describe("HeldNote", () => {
  it("says a channel run waited for the deployment stop, with the recorded resume time", () => {
    const html = renderToStaticMarkup(<HeldNote view={view({ channelInboxAdmission: "a", channelHeldByStop: held })} />);
    expect(html).toContain('data-testid="turn-held"');
    expect(html).toContain(`Held while the deployment was stopped · ran after resume at <time dateTime="${held.releasedAt}">${clock(held.releasedAt)}</time>`);
  });

  it("shows nothing for a run the serve did not record as held", () => {
    expect(renderToStaticMarkup(<HeldNote view={view()} />)).toBe("");
    expect(renderToStaticMarkup(<HeldNote view={undefined} />)).toBe("");
    expect(renderToStaticMarkup(<HeldNote view={view({ channelInboxAdmission: "a" })} />)).toBe("");
  });

  it("shows nothing when the recorded times are not times", () => {
    for (const bad of [{ ...held, releasedAt: "later" }, { ...held, releasedAt: 5 }, "held", null, []]) {
      expect(renderToStaticMarkup(<HeldNote view={view({ channelHeldByStop: bad as never })} />)).toBe("");
    }
  });

  it("says a redelivered Slack event ran once and how many duplicate deliveries were dropped, only from the recorded counts", () => {
    const html = (channelDelivery: unknown) => renderToStaticMarkup(<HeldNote view={view({ channelDelivery: channelDelivery as never })} />);
    expect(html({ slackRetry: 2, duplicatesDropped: 1 })).toContain('data-testid="turn-delivery">Slack retry 2 · ran once · 1 duplicate delivery dropped</p>');
    expect(html({ duplicatesDropped: 3 })).toContain('data-testid="turn-delivery">3 duplicate deliveries dropped</p>');
    expect(html({ slackRetry: 1 })).toContain('data-testid="turn-delivery">Slack retry 1 · ran once</p>');
    for (const bad of [{ slackRetry: 0, duplicatesDropped: -1 }, { slackRetry: "2" }, "retry", null, []]) expect(html(bad)).toBe("");
  });
});
